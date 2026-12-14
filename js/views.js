/* views.js — all screens & renderers */
(function (global) {
  'use strict';
  const C = global.CONST;
  const esc = global.UI.esc;
  // A stored time as a list shows it: 09:00, never 9:00; a text that is not a time as itself, its hidden characters made visible. Escaped.
  const tl = (t) => esc(global.UI.timeShown(t) || global.UI.visibleText(t));
  const ic = global.UI.icon;
  const fmt = global.UI.fmtDate;
  const today = global.UI.today;
  const DATE_LOCALE = global.UI.DATE_LOCALE;

  /* ---------------- Admin Mode (owner's ruling A1) ----------------
     Without Admin Mode a person can make bookings and work inside an existing project; everything
     on the facility's side is refused (see "Admin Mode is the permission level" in CLAUDE.md).
     A control that would always be refused is drawn disabled, with the reason as its tooltip, so a
     person can see it exists and what to do. `data-admin-gate` names what it does: the browser
     specs find every such control by it, and it is the same phrase the refusal toast uses. */
  function adminOn() { return global.UI.storage.getItem('admin-mode') === '1'; }
  function adminHint(what) { return `Turn on Admin Mode (the switch in the top bar) to ${what}.`; }
  // Attributes for a button that needs Admin Mode: with it on, the button's usual tooltip (if any);
  // with it off, disabled and saying what to do. Never put a second `title` on the same element.
  function gate(what, title) {
    if (adminOn()) return title ? ` title="${esc(title)}"` : '';
    return ` disabled data-admin-gate="${esc(what)}" title="${esc(adminHint(what))}"`;
  }
  // Same for a form control (an input or select) inside a card the whole of which needs Admin Mode.
  function gateField(what) {
    return adminOn() ? '' : ` disabled data-admin-gate="${esc(what)}" title="${esc(adminHint(what))}"`;
  }
  // A one-line note above a screen or card whose controls are disabled, so the reason is in plain
  // sight and not only in a tooltip. Empty when Admin Mode is on.
  function adminNote(text, id) {
    return adminOn() ? '' : `<div class="admin-hint"${id ? ` id="${id}"` : ''} data-admin-note>${esc(text)} Turn on Admin Mode with the switch in the top bar.</div>`;
  }

  // Small inline tag chips for a booking's `tags` column, shared by the Bookings & Syncs card,
  // the Project Costs table and the calendar chip. Returns '' when there are no tags.
  function tagChips(tags) {
    const list = global.UI.parseTags(tags);
    if (!list.length) return '';
    return `<span class="chips" style="display:inline-flex;gap:4px;margin-left:6px">${list.map((t) => `<span class="chip-sm">${esc(t)}</span>`).join('')}</span>`;
  }

  /* ---------------- Dashboard ---------------- */
  // One milestone line for the Dashboard's quick lists (Upcoming / Overdue / Due Today): name and
  // project (click opens the project), a clickable status badge, and the due date.
  function msQuickRow(m, badgeCls, badgeLabel, dateStyle) {
    return `
            <div class="row milestone-quick-row">
              <div class="grow row-link" data-goto="project" data-id="${esc(m.project_id)}">
                <div class="font-medium">${esc(m.name)}</div>
                <div class="faint small">${esc(m.project_title)}</div>
              </div>
              <span class="ms-quick-meta">
                <span class="badge ${badgeCls} clickable" data-act="toggle-ms-status" data-id="${m.id}" title="Click to set status">${esc(badgeLabel)}</span>
                <span class="mono small"${dateStyle ? ` style="${dateStyle}"` : ''}>${fmt(m.due_date)}</span>
              </span>
            </div>`;
  }

  function dashboard() {
    const now = today();
    const counts = {};
    for (const s of global.DB.vocabList('STATUS')) counts[s] = 0;
    const stRows = global.DB.rows('SELECT status, COUNT(*) as n FROM projects WHERE is_archived=0 GROUP BY status');
    for (const r of stRows) counts[r.status] = r.n;
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    const active = counts['Active'] || 0;

    const winStr = global.UI.todayPlusDays(30);
    const upcoming = global.DB.rows(`
      SELECT m.id, m.name, m.due_date, m.status, p.id as project_id, p.title as project_title
      FROM milestones m JOIN projects p ON p.id = m.project_id
      WHERE p.is_archived=0 AND m.due_date IS NOT NULL AND m.due_date >= ? AND m.due_date <= ? AND m.status != 'done'
      ORDER BY m.due_date ASC LIMIT 10`, [now, winStr]);

    const overdue = global.DB.rows(`
      SELECT m.id, m.name, m.due_date, m.status, p.id as project_id, p.title as project_title
      FROM milestones m JOIN projects p ON p.id = m.project_id
      WHERE p.is_archived=0 AND m.due_date IS NOT NULL AND m.due_date < ? AND m.status != 'done'
      ORDER BY m.due_date ASC LIMIT 10`, [now]);

    const agendaDate = global.UI.fmtLongDate(new Date());

    const bookingsToday = global.DB.rows(`
      SELECT m.id, m.title, m.start_time, m.end_time, m.is_cancelled, m.billing_retained, m.project_id, p.title AS project_title,
             (SELECT GROUP_CONCAT(i.name || CASE WHEN i.is_retired THEN ' (Retired)' ELSE '' END, ', ') FROM meeting_instruments mi JOIN instruments i ON i.id=mi.instrument_id WHERE mi.meeting_id=m.id) AS instruments,
             (SELECT GROUP_CONCAT(pe.name || CASE WHEN pe.is_retired THEN ' (Retired)' ELSE '' END, ', ') FROM meeting_staff ms JOIN people pe ON pe.id=ms.person_id WHERE ms.meeting_id=m.id) AS staff
      FROM meetings m LEFT JOIN projects p ON p.id=m.project_id
      WHERE m.date=? AND (m.project_id IS NULL OR p.is_archived=0)
      ORDER BY ${global.DB.timeOrder('m.start_time')}, m.id`, [now]);

    const msToday = global.DB.rows(`
      SELECT m.id, m.name, m.due_date, m.status, p.id AS project_id, p.title AS project_title
      FROM milestones m JOIN projects p ON p.id = m.project_id
      WHERE p.is_archived=0 AND m.due_date=?
      ORDER BY m.status='done', m.id`, [now]);

    return `
    <div class="grid cols-4 mb-16">
      <div class="card stat"><span class="n">${total}</span><span class="l">Total Projects</span></div>
      <div class="card stat"><span class="n" style="color:var(--primary)">${active}</span><span class="l">Active</span></div>
      <div class="card stat"><span class="n" style="color:var(--danger)">${overdue.length}</span><span class="l">Overdue Milestones</span></div>
      <div class="card stat"><span class="n" style="color:var(--success)">${counts['Completed'] || 0}</span><span class="l">Completed</span></div>
    </div>
    <div class="grid cols-2">
      <div class="card">
        <div class="card-title">${ic('target')} Upcoming Milestones (Next 30 Days)</div>
        <div class="card-body">
          ${upcoming.length ? upcoming.map((m) => msQuickRow(m, m.status === 'in-progress' ? 'primary' : 'neutral', global.UI.msStatusLabel(m.status))).join('') : emptyState('calendar', 'Nothing due soon', 'No pending milestones in the next 30 days.')}
        </div>
      </div>
      <div class="card">
        <div class="card-title" style="color:var(--danger)">${ic('alert')} Overdue Milestones</div>
        <div class="card-body">
          ${overdue.length ? overdue.map((m) => msQuickRow(m, 'danger', global.UI.msStatusLabel('overdue'), 'color:var(--danger)')).join('') : emptyState('check', 'All clear', 'No overdue milestones across any active project.')}
        </div>
      </div>
    </div>
    <div class="card mt-16">
      <div class="card-title">${ic('calendar')} Today's Agenda — ${esc(agendaDate)}</div>
      <div class="card-body">
        <div class="grid cols-2">
          <div>
            <div class="card-title">Bookings Today (${bookingsToday.length})</div>
            <div class="card-body">
              ${bookingsToday.length ? bookingsToday.map((m) => {
                const start = m.start_time ? m.start_time : 'All day';
                const end = m.start_time && m.end_time ? m.end_time : '';
                const startShown = m.start_time ? tl(start) : 'All day';
                return `
                <div class="row milestone-quick-row ${m.is_cancelled ? 'row-retired' : ''}" data-act="edit-booking" data-id="${m.id}" style="cursor:pointer">
                  <span class="mono small">${startShown}${end ? '–' + tl(end) : ''}</span>
                  <div class="grow">
                    <div class="font-medium">${esc(m.title)}</div>
                    <div class="faint small">${m.project_title ? esc(m.project_title) : 'Facility-wide'}${m.instruments ? ' · ' + esc(m.instruments) : ''}${m.staff ? ' · ' + esc(m.staff) : ''}</div>
                  </div>
                  ${global.UI.cancelledBadge(m)}
                </div>`;
              }).join('') : emptyState('calendar', 'No bookings today', 'Bookings dated today will appear here.')}
            </div>
          </div>
          <div>
            <div class="card-title">Milestones Due Today (${msToday.length})</div>
            <div class="card-body">
              ${msToday.length ? msToday.map((m) => msQuickRow(m, m.status === 'done' ? 'success' : m.status === 'in-progress' ? 'primary' : 'neutral', global.UI.msStatusLabel(m.status))).join('') : emptyState('target', 'Nothing due today', 'Milestones due today will appear here.')}
            </div>
          </div>
        </div>
      </div>
    </div>`;
  }

  /* ---------------- Projects list ---------------- */
  let projectFilter = { query: '', status: '', priority: '', modality: '', showArchived: false };
  function setProjectFilter(f) {
    projectFilter = Object.assign(projectFilter, f);
    global.App.refresh();
  }

  function projects() {
    const allProjects = global.DB.rows(`
      SELECT p.*,
             (SELECT COUNT(*) FROM milestones m WHERE m.project_id = p.id) as ms_total,
             (SELECT COALESCE(SUM(CASE WHEN m.status='done' THEN 1 ELSE 0 END),0) FROM milestones m WHERE m.project_id = p.id) as ms_done,
             pe.name as pi_name
      FROM projects p
      LEFT JOIN people pe ON pe.id = p.pi_id
      ORDER BY p.is_archived, p.updated_at DESC`);
    const archivedCount = allProjects.filter((p) => p.is_archived).length;

    // Apply client-side filters
    const qLower = (projectFilter.query || '').trim().toLowerCase();
    const rows = allProjects.filter((p) => {
      // Archived projects keep everything (team, instruments, bookings and their billing) but
      // step out of the day-to-day registry until the toggle brings them back.
      if (p.is_archived && !projectFilter.showArchived) return false;
      if (projectFilter.status && p.status !== projectFilter.status) return false;
      if (projectFilter.priority && p.priority !== projectFilter.priority) return false;
      if (projectFilter.modality && !(p.modality || '').includes(projectFilter.modality)) return false;
      if (qLower) {
        const textToSearch = `${p.title} ${p.code} ${p.pi_name || ''} ${p.funding || ''} ${p.modality || ''} ${p.sample || ''} ${p.tags || ''} ${p.notes || ''}`.toLowerCase();
        if (!textToSearch.includes(qLower)) return false;
      }
      return true;
    });

    return `
    <div class="card mb-16">
      <div class="filter-bar">
        <div class="search-input-wrap grow">
          <span class="search-icon">${ic('search')}</span>
          <input type="text" class="input search-input" id="proj-search" placeholder="Search by title, code, PI, tags, modality, funding..." value="${esc(projectFilter.query)}" />
        </div>
        <select class="input select-filter" id="proj-status-filter" style="width:140px">
          <option value="">All Statuses</option>
          ${global.DB.vocabList('STATUS').map((s) => `<option value="${esc(s)}" ${projectFilter.status === s ? 'selected' : ''}>${esc(s)}</option>`).join('')}
        </select>
        <select class="input select-filter" id="proj-priority-filter" style="width:130px">
          <option value="">All Priorities</option>
          ${C.PRIORITY.map((pr) => `<option value="${pr}" ${projectFilter.priority === pr ? 'selected' : ''}>${pr}</option>`).join('')}
        </select>
        <select class="input select-filter" id="proj-modality-filter" style="width:140px">
          <option value="">All Modalities</option>
          ${C.MODALITY.map((m) => `<option value="${m}" ${projectFilter.modality === m ? 'selected' : ''}>${m}</option>`).join('')}
        </select>
        <button class="btn btn-secondary" data-act="export-all-xlsx" title="Export all projects to one spreadsheet">${ic('file')} Export All</button>
        ${archivedCount ? `<label class="retired-toggle" data-tooltip="Archived projects keep their team, instruments, bookings and billing"><input type="checkbox" id="proj-archived-filter" ${projectFilter.showArchived ? 'checked' : ''} /> Show archived (${archivedCount})</label>` : ''}
        <button class="btn btn-primary" data-act="new-project"${gate('create a project')}>${ic('plus')} New Project</button>
      </div>
    </div>
    ${adminNote('Creating, archiving and duplicating projects needs Admin Mode. Existing projects can be edited without it.', 'projects-admin-note')}

    ${!rows.length ? (allProjects.length
      // Whether a FILTER is set is the wrong question: rows can also be hidden because every
      // project is archived and the "Show archived" toggle is off, which sets no filter at all.
      // The only thing that distinguishes the two empty states is whether any project EXISTS —
      // if one does, something is hiding it and the filter bar is where to look; if none does,
      // blaming a filter the user never set just sends them hunting. Same rule as people() and
      // instruments() below.
      ? emptyState('folder', 'No matching projects', 'Try changing your search or filters.')
      : emptyState('folder', 'No projects yet', adminOn() ? 'Create your first project to start tracking.' : 'Create your first project to start tracking. This needs Admin Mode: turn it on with the switch in the top bar first.')) : `
    <div class="card">
      <div class="tbl-wrap">
        <table class="tbl">
          <colgroup>
            <col style="width:24%"><col style="width:10%"><col style="width:9%"><col style="width:15%">
            <col style="width:15%"><col style="width:9%"><col style="width:11%"><col style="width:7%">
          </colgroup>
          <thead>
            <tr>
              <th>Project</th>
              <th>Status</th>
              <th>Priority</th>
              <th>PI</th>
              <th>Modality / Tags</th>
              <th>Progress</th>
              <th>Timeline</th>
              <th style="text-align:right">Actions</th>
            </tr>
          </thead>
          <tbody>
            ${rows.map((p) => {
              const total = p.ms_total || 0;
              const done = p.ms_done || 0;
              const pct = total ? Math.round((done / total) * 100) : 0;
              const flags = (p.flags || '').split(',').filter(Boolean);
              return `
              <tr class="row-link ${p.is_archived ? 'row-retired' : ''}" data-goto="project" data-id="${p.id}">
                <td>
                  <div style="font-weight:600;font-size:14px;color:var(--text)">${esc(p.title)}${p.is_archived ? ' <span class="badge neutral" data-tooltip="Archived — every record kept, out of the active registry">Archived</span>' : ''}</div>
                  <div class="faint mono small">Code: ${esc(p.code)}</div>
                </td>
                <td>${statusBadge(p.status)}</td>
                <td><span class="badge ${p.priority === 'High' ? 'danger' : p.priority === 'Low' ? 'neutral' : 'warning'}">${esc(p.priority || 'Medium')}</span></td>
                <td class="muted small">${esc(p.pi_name || '—')}</td>
                <td>
                  <div class="chips">
                    ${p.modality ? `<span class="chip-sm">${esc(p.modality)}</span>` : ''}
                    ${p.sample ? `<span class="chip-sm">${esc(p.sample)}</span>` : ''}
                    ${flags.map((f) => `<span class="badge danger" style="padding:1px 6px;font-size:10px">${esc(f)}</span>`).join('')}
                  </div>
                </td>
                <td>
                  <div class="row" style="gap:6px">
                    <div class="progress seg" style="width:80px"><i style="width:${pct}%"></i></div>
                    <span class="mono small faint">${pct}%</span>
                  </div>
                  <div class="faint small">${done}/${total} done</div>
                </td>
                <td class="mono small">
                  <div>${fmt(p.start_date)}</div>
                  <div class="faint">to ${fmt(p.end_date)}</div>
                </td>
                <td style="text-align:right;white-space:nowrap">
                  <button class="btn btn-ghost btn-xs" data-act="edit-project" data-id="${p.id}" title="Edit Project">${ic('edit')}</button>
                  <button class="btn btn-ghost btn-xs" data-goto="project" data-id="${p.id}" title="Open Details">${ic('chevron')}</button>
                </td>
              </tr>`;
            }).join('')}
          </tbody>
        </table>
      </div>
    </div>`}`;
  }

  function statusBadge(s) {
    const map = {
      'Initiated': 'neutral', 'Submitted for review': 'warning', 'Under review': 'warning',
      'Kickoff scheduled': 'primary', 'Active': 'primary', 'On-hold': 'warning',
      'Completed': 'success', 'Invoiced': 'warning', 'Paid': 'success', 'Archived': 'neutral'
    };
    return `<span class="badge ${map[s] || 'neutral'}">${esc(s)}</span>`;
  }

  // One role pill per person. Green means the billing flag (people.is_staff), which is what the
  // staff picker, Rate/hr and exports key on — the free-text Role / Position alone never makes a
  // person billable, so a role of 'Facility Staff' without the flag stays neutral.
  function typeBadge(type, isStaff) {
    if (isStaff) return `<span class="badge success" data-tooltip="Billable by the hour on bookings">${esc(type || 'Facility Staff')}</span>`;
    return `<span class="badge ${type === 'PI' ? 'primary' : 'neutral'}">${esc(type || '—')}</span>`;
  }

  /* ---------------- Project detail ---------------- */
  function projectDetail(id) {
    const p = global.DB.row(`
      SELECT p.*, pe.name as pi_name, g.name as grant_name, g.number as grant_number, g.is_retired as grant_is_retired
      FROM projects p
      LEFT JOIN people pe ON pe.id = p.pi_id
      LEFT JOIN grants g ON g.id = p.grant_id
      WHERE p.id=?`, [id]);
    if (!p) return emptyState('folder', 'Project not found', 'This project may have been deleted.');
    // No denormalized grant-name column — the Settings name/number toggle would make a frozen
    // string wrong by design, so this always joins fresh and resolves via DB.grantLabel (the one
    // shared label helper app.js/views.js/exports.js all read).
    const grantDisplayStr = p.grant_id
      ? global.UI.retiredName(global.DB.grantLabel({ name: p.grant_name, number: p.grant_number }), p.grant_is_retired)
      : '';

    const ppl = global.DB.rows(`
      SELECT pp.role, pe.id, pe.name, pe.type, pe.email, pe.is_retired
      FROM project_people pp
      JOIN people pe ON pe.id = pp.person_id
      WHERE pp.project_id=?`, [id]);

    const inst = global.DB.rows(`
      SELECT pi.instrument_id, i.name, i.kind, i.status, i.is_retired
      FROM project_instruments pi
      JOIN instruments i ON i.id = pi.instrument_id
      WHERE pi.project_id=?`, [id]);

    const ms = global.DB.rows(`
      SELECT m.*,
             (SELECT GROUP_CONCAT(pe.name || CASE WHEN pe.is_retired THEN ' (Retired)' ELSE '' END, ', ') FROM milestone_owners mo JOIN people pe ON pe.id = mo.person_id WHERE mo.milestone_id = m.id) as owners,
             (SELECT GROUP_CONCAT(i.name || CASE WHEN i.is_retired THEN ' (Retired)' ELSE '' END, ', ') FROM milestone_instruments mi JOIN instruments i ON i.id = mi.instrument_id WHERE mi.milestone_id = m.id) as instruments
      FROM milestones m
      WHERE m.project_id=?
      ORDER BY m.due_date IS NULL, m.due_date ASC, m.id ASC`, [id]);

    const kv = global.DB.rows('SELECT * FROM kv WHERE project_id=? ORDER BY id ASC', [id]);
    // Research outputs (roadmap 3.3) — the funnel's exit stage. Cloned from the same
    // "load flat, query fresh, no denormalized name column" pattern as kv above.
    // Ordered in JS via DB.outputEffectiveDate (LOCAL calendar day fallback for a blank `date`),
    // never SQL date(created_at), which is the UTC day — see that helper's comment.
    const outputs = global.DB.rows(`SELECT po.*, f.name AS file_name, f.kind AS file_kind, f.path AS file_path FROM project_outputs po LEFT JOIN files f ON f.id = po.file_id WHERE po.project_id=?`, [id])
      .sort((a, b) => {
        const ea = global.DB.outputEffectiveDate(a), eb = global.DB.outputEffectiveDate(b);
        if (ea !== eb) return ea < eb ? 1 : -1;
        return b.id - a.id;
      });
    const mtgs = global.DB.rows(`
      SELECT m.*, g.name as grant_name, g.number as grant_number, g.is_retired as grant_is_retired
      FROM meetings m
      LEFT JOIN grants g ON g.id = m.grant_id
      WHERE m.project_id=?
      ORDER BY m.date DESC, m.id DESC`, [id]);
    // Standalone service entries (roadmap 2.3) — no denormalized name columns, so staff/
    // instrument/grant are joined fresh here, same as the bookings query above.
    const entries = global.DB.rows(`
      SELECT se.*, g.name as grant_name, g.number as grant_number, g.is_retired as grant_is_retired,
             pe.name as person_name, pe.is_retired as person_retired,
             i.name as instrument_name, i.is_retired as instrument_retired
      FROM service_entries se
      LEFT JOIN grants g ON g.id = se.grant_id
      LEFT JOIN people pe ON pe.id = se.person_id
      LEFT JOIN instruments i ON i.id = se.instrument_id
      WHERE se.project_id=?
      ORDER BY se.date DESC, se.id DESC`, [id]);
    const files = global.DB.rows('SELECT * FROM files WHERE project_id=? ORDER BY created_at DESC', [id]);
    const prog = global.DB.projectProgress(p.id);
    const flags = (p.flags || '').split(',').filter(Boolean);

    return `
    <div class="card mb-16 project-header-card">
      <div class="row" style="align-items:flex-start;flex-wrap:wrap;gap:12px">
        <div class="grow">
          <div class="row" style="gap:10px;flex-wrap:wrap">
            <span class="project-title">${esc(p.title)}</span>
            ${statusBadge(p.status)}
            <span class="badge ${p.priority === 'High' ? 'danger' : p.priority === 'Low' ? 'neutral' : 'warning'}">${esc(p.priority || 'Medium')} Priority</span>
          </div>
          <div class="faint small mt-8" style="display:flex;gap:16px;flex-wrap:wrap">
            <span><strong>Code:</strong> <span class="mono">${esc(p.code)}</span> <button class="btn btn-ghost btn-xs" data-act="copy" data-copy="${esc(global.UI.withoutHidden(p.code))}" data-copy-label="Project code copied" title="Copy Project Code">${ic('copy')}</button></span>
            <span><strong>PI:</strong> ${esc(p.pi_name || 'None')}</span>
            <span><strong>Created:</strong> ${fmt(p.created_at)}</span>
            <span><strong>Timeline:</strong> ${fmt(p.start_date)} → ${fmt(p.end_date)}</span>
          </div>
        </div>
        <div class="row" style="gap:8px;flex-wrap:wrap" data-tour="proj-exports">
          <button class="btn btn-primary btn-sm" data-act="edit-project" data-id="${p.id}">${ic('edit')} Edit Project</button>
          <button class="btn btn-secondary btn-sm" data-act="duplicate-project" data-id="${p.id}"${gate('duplicate a project', 'Duplicate as a new project template')}>${ic('layers')} Duplicate</button>
          <button class="btn btn-secondary btn-sm" data-act="export-xlsx" title="Export Spreadsheet">${ic('file')} XLSX</button>
          <button class="btn btn-secondary btn-sm" data-act="export-docx" title="Export Word Document">${ic('file')} DOCX</button>
          <button class="btn btn-secondary btn-sm" data-act="export-pdf" title="Export Formatted PDF">${ic('file')} PDF</button>
          ${p.is_archived
            ? `<button class="btn btn-secondary btn-sm" data-act="restore-project" data-id="${p.id}"${gate('restore a project', 'Restore to the active registry')}>${ic('rocket')} Restore</button>`
            : `<button class="btn btn-secondary btn-sm" data-act="archive-project"${gate('archive a project', 'Archive — keeps the team, instruments, bookings and billing')}>${ic('archive')} Archive</button>`}
        </div>
      </div>

      ${p.is_archived ? `<div class="archived-banner mt-16">${ic('archive')} <span>This project is archived. Its team, instruments, milestones, bookings and billing are all kept — it's simply out of the active registry. Use <strong>Restore</strong> to bring it back.</span></div>` : ''}

      <!-- Quick Status Lifecycle Bar -->
      <div class="lifecycle-bar mt-16">
        <span class="faint small font-medium">Quick Status:</span>
        <div class="row" style="gap:6px;flex-wrap:wrap">
          ${global.DB.vocabList('STATUS').map((st) => `
            <button class="btn btn-sm ${p.status === st ? 'btn-primary' : 'btn-ghost'}" data-act="set-project-status" data-status="${esc(st)}">
              ${esc(st)}
            </button>
          `).join('')}
          <button class="btn btn-sm btn-secondary" data-act="vocab-add" data-cat="STATUS" data-target="" data-label="Status"${adminOn() ? ' data-tooltip="Add a custom project status"' : gate('add a new list term')}>${ic('plus')} Add Status</button>
        </div>
      </div>
    </div>

    <!-- Progress Card -->
    <div class="card mb-16">
      <div class="row mb-8">
        <div class="grow"><span class="card-title">${ic('target')} Overall Progress</span></div>
        <span class="mono font-medium">${prog.pct}% (${prog.done} of ${prog.total} milestones done)</span>
      </div>
      <div class="progress seg" style="height:12px"><i style="width:${prog.pct}%"></i></div>
    </div>

    <div class="grid cols-2 mb-16">
      <!-- Project Metadata & Tags Card -->
      <div class="card">
        <div class="row mb-8">
          <div class="grow"><span class="card-title">${ic('tag')} Metadata &amp; Tags</span></div>
          <button class="btn btn-ghost btn-sm" data-act="kv-add">${ic('plus')} Add Field</button>
        </div>
        <div class="card-body">
          <div class="metadata-grid">
            <div class="meta-item"><span class="meta-label">Funding:</span> <span class="meta-val">${esc(p.funding || '—')}</span></div>
            <div class="meta-item"><span class="meta-label">Grant:</span> <span class="meta-val">${grantDisplayStr ? esc(grantDisplayStr) : '—'}</span></div>
            <div class="meta-item"><span class="meta-label">Modality:</span> <span class="meta-val">${esc(p.modality || '—')}</span></div>
            <div class="meta-item"><span class="meta-label">Sample Type:</span> <span class="meta-val">${esc(p.sample || '—')}</span></div>
            <div class="meta-item"><span class="meta-label">Flags:</span> <span class="meta-val">${flags.length ? flags.map((f) => `<span class="badge danger">${esc(f)}</span>`).join(' ') : '—'}</span></div>
            <div class="meta-item" style="grid-column: span 2"><span class="meta-label">Tags:</span> <span class="meta-val">${esc(p.tags || '—')}</span></div>
            ${p.notes ? `<div class="meta-item" style="grid-column: span 2"><span class="meta-label">Notes:</span> <span class="meta-val">${esc(p.notes)}</span></div>` : ''}
          </div>

          ${kv.length ? `
          <div class="divider"></div>
          <div class="kv">
            ${kv.map((r) => `
              <div class="kv-row">
                <span class="k">${esc(r.key)}</span>
                <span class="v">${esc(r.value)}</span>
                <div class="row" style="gap:4px">
                  <span class="del" data-act="kv-edit" data-id="${r.id}" title="Edit Field">${ic('edit')}</span>
                  <span class="del" data-act="kv-del" data-id="${r.id}" title="Delete Field">${ic('x')}</span>
                </div>
              </div>`).join('')}
          </div>` : ''}
        </div>
      </div>

      <!-- Team Card -->
      <div class="card" data-tour="proj-team">
        <div class="row mb-8">
          <div class="grow"><span class="card-title">${ic('users')} Team &amp; Collaborators</span></div>
          <button class="btn btn-ghost btn-sm" data-act="add-project-person">${ic('plus')} Add Member</button>
        </div>
        <div class="card-body">
          ${ppl.length ? ppl.map((r) => `
            <div class="person-card">
              <div class="avatar">${esc((r.name || '?')[0])}</div>
              <div class="grow">
                <div style="font-weight:600">${esc(global.UI.retiredName(r.name, r.is_retired))} <span class="badge neutral" style="font-size:10.5px">${esc(r.type)}</span></div>
                <div class="faint small">${r.role ? 'Role: ' + esc(r.role) + ' · ' : ''}${esc(r.email || '')}</div>
              </div>
              ${r.id === p.pi_id ? '' : `<button class="btn btn-ghost btn-sm" data-act="remove-project-person" data-id="${r.id}" title="Remove Member">${ic('trash')}</button>`}
            </div>`).join('') : emptyState('users', 'No team members', 'Add collaborators, PIs, or technicians to this project.')}
        </div>
      </div>
    </div>

    <!-- Research Outputs Card (roadmap 3.3) — cloned from the Custom Fields card's add/edit/
         delete pattern above; the funnel's exit stage lives here per-project. Rows are clickable
         (opens the read-only detail); the type badge is a sibling edit-action hit target placed
         before the row's view button (HTML forbids nesting interactive elements, and buttons
         can't nest a role="button" span), styled to sit on the same line as the title via flex-wrap.
         The card itself is a drop zone for dragging a PDF straight onto it; "Attach PDF" opens the
         same hidden file input by click. -->
    <div class="card mb-16 output-drop" data-drop-outputs="${p.id}">
      <div class="row mb-8">
        <div class="grow"><span class="card-title">${ic('tag')} Research Outputs</span></div>
        <button class="btn btn-ghost btn-sm" data-act="output-pick-file" data-project-id="${p.id}">${ic('file-plus')} Attach PDF</button>
        <button class="btn btn-ghost btn-sm" data-act="output-add" data-project-id="${p.id}">${ic('plus')} Add Output</button>
        <input type="file" accept="application/pdf,.pdf" class="visually-hidden-input" data-output-file-input="${p.id}" hidden>
      </div>
      <div class="card-body">
        ${outputs.length ? `
        <div class="output-list">
          ${outputs.map((o) => {
            const doiHref = global.UI.doiUrl(o.doi);
            const rawAuthors = o.authors || '';
            const authors = rawAuthors.length > 80 ? esc(rawAuthors.slice(0, 80)) + '…' : esc(rawAuthors);
            const dateStr = o.reference ? esc(o.reference) + ' — ' : '';
            return `
          <div class="output-row">
            <span class="badge neutral output-type" role="button" tabindex="0" data-act="output-edit" data-id="${o.id}" title="Edit Output" aria-label="Edit ${esc(o.type)} Output: ${esc(o.title)}" style="text-transform:capitalize">${esc(o.type)}</span>
            <button type="button" class="output-main" data-act="output-view" data-id="${o.id}" aria-label="View Output: ${esc(o.title)}">
              <span class="output-title">${esc(o.title)}</span>
              ${o.acknowledges_facility ? `<span class="badge success">Acknowledged</span>` : ''}
              ${o.file_name ? `<span class="faint small">${ic('file')} ${esc(o.file_name)}</span>` : ''}
              <span class="faint small output-meta" style="display:block">${authors ? authors + ' · ' : ''}${dateStr}${fmt(global.DB.outputEffectiveDate(o))}</span>
            </button>
            <div class="output-links">
              ${doiHref ? `<a class="file-link" href="${esc(doiHref)}" target="_blank" rel="noopener noreferrer">DOI ${ic('external')}</a>` : ''}
              ${global.UI.isSafeUrl(o.url) ? `<a class="file-link" href="${esc(o.url)}" target="_blank" rel="noopener noreferrer">Link ${ic('external')}</a>` : ''}
              ${o.file_kind === 'upload' ? `<button type="button" class="btn btn-secondary btn-sm" data-act="download-file" data-id="${esc(o.file_id)}" data-name="${esc(o.file_name)}">Download</button>` : ''}
              ${o.file_kind === 'link' && global.UI.isSafeUrl(o.file_path) ? `<a class="file-link" href="${esc(o.file_path)}" target="_blank" rel="noopener noreferrer" data-tooltip="${esc(o.file_path)}">File ${ic('external')}</a>` : ''}
              <span class="del" role="button" tabindex="0" aria-label="Delete Output" data-act="output-del" data-id="${o.id}" title="Delete Output">${ic('x')}</span>
            </div>
          </div>`;
          }).join('')}
        </div>
        <div class="drop-hint">${ic('file-plus')} Drop a PDF here or use Attach PDF to log it as an output — the title is read from the file when it has one.</div>
        ` : `${emptyState('tag', 'No research outputs yet', 'Log a publication, acknowledgement, dataset, or other output once this project produces one.')}
        <div class="drop-hint">${ic('file-plus')} Drop a PDF here or use Attach PDF to log it as an output — the title is read from the file when it has one.</div>`}
      </div>
    </div>

    <!-- Instruments Card -->
    <div class="card mb-16">
      <div class="row mb-8">
        <div class="grow"><span class="card-title">${ic('cpu')} Assigned Instruments</span></div>
        <button class="btn btn-ghost btn-sm" data-act="add-project-instrument">${ic('plus')} Assign Instrument</button>
      </div>
      <div class="card-body">
        ${inst.length ? `
        <div class="grid cols-3">
          ${inst.map((i) => `
            <div class="instrument-box">
              <div class="row">
                <span class="font-medium grow">${esc(global.UI.retiredName(i.name, i.is_retired))}</span>
                <span class="badge neutral">${esc(i.status)}</span>
                <button class="btn btn-ghost btn-sm" data-act="remove-project-instrument" data-id="${esc(i.instrument_id)}" title="Remove Instrument">${ic('trash')}</button>
              </div>
              <div class="faint small mt-8">${esc(i.kind || 'Facility Instrument')}</div>
            </div>`).join('')}
        </div>` : emptyState('cpu', 'No instruments linked', 'Link instruments used by this project.')}
      </div>
    </div>

    <!-- Milestones Timeline Card -->
    <div class="card mb-16" data-tour="proj-milestones">
      <div class="row mb-8">
        <div class="grow"><span class="card-title">${ic('target')} Milestones &amp; Deliverables</span></div>
        <button class="btn btn-primary btn-sm" data-act="add-milestone">${ic('plus')} Add Milestone</button>
      </div>
      <div class="card-body">
        ${ms.length ? ms.map((r) => milestoneRow(r, p.id)).join('') : emptyState('target', 'No milestones yet', 'Add deliverables and track due dates and progress.')}
      </div>
    </div>

    <!-- Project Costs Card — a running list of every booking's stored cost snapshot (see
         computeBookingBOM in app.js for how each figure below was originally computed; these
         are the numbers as saved at booking time, not recalculated live) plus every standalone
         service entry (roadmap 2.3), which follows the identical counting rule. -->
    <div class="card mb-16">
      <div class="row mb-8">
        <div class="grow"><span class="card-title">${ic('tag')} Project Costs</span></div>
        <span class="mono font-medium">${esc(global.UI.fmtMoney(
          mtgs.reduce((s, m) => s + ((m.is_cancelled && !m.billing_retained) ? 0 : (m.total_cost || 0)), 0) +
          entries.reduce((s, e) => s + ((e.is_cancelled && !e.billing_retained) ? 0 : (e.total_cost || 0)), 0)
        ))} total</span>
        <button class="btn btn-ghost btn-sm" data-act="add-service-entry" data-project-id="${p.id}"${gate('add a service entry', 'Log standalone billable work outside any booking')}>${ic('plus')} Service Entry</button>
      </div>
      <div class="card-body">
        ${mtgs.length ? `
        <div class="tbl-wrap">
          <table class="tbl">
            <thead><tr><th>Booking</th><th>Grant</th><th>Tier</th><th>Date / Time</th><th style="text-align:right">Subtotal</th><th style="text-align:right">Before Tax</th><th style="text-align:right">Total</th><th style="text-align:right">Details</th></tr></thead>
            <tbody>
              ${mtgs.map((m) => {
                const waived = m.is_cancelled && !m.billing_retained;
                const bookingGrantStr = m.grant_id
                  ? global.UI.retiredName(global.DB.grantLabel({ name: m.grant_name, number: m.grant_number }), m.grant_is_retired)
                  : '';
                // Resolved fresh from the STORED tier_id (a snapshot column, like grant_id) —
                // null/legacy bookings (priced via the Internal+External fallback) show '—'.
                const tierStr = global.DB.tierLabel(m.tier_id);
                return `
                <tr class="${m.is_cancelled ? 'row-retired' : ''}">
                  <td class="font-medium small">${esc(m.title)}${m.is_cancelled ? ' ' + global.UI.cancelledBadge(m) : ''}${tagChips(m.tags)}</td>
                  <td class="small">${bookingGrantStr ? esc(bookingGrantStr) : '<span class="faint">—</span>'}</td>
                  <td class="small">${tierStr === '—' ? '<span class="faint">—</span>' : esc(tierStr)}</td>
                  <td class="mono small faint">${fmt(m.date)}${m.start_time ? ' ' + tl(m.start_time) + (m.end_time ? '–' + tl(m.end_time) : '') : ''}</td>
                  <td class="mono small" style="text-align:right">${esc(global.UI.fmtMoney(m.subtotal || 0))}</td>
                  <td class="mono small" style="text-align:right">${esc(global.UI.fmtMoney(m.total_before_tax || 0))}</td>
                  <td class="mono font-medium" style="text-align:right">${waived ? `<span class="faint" style="text-decoration:line-through">${esc(global.UI.fmtMoney(m.total_cost || 0))}</span>` : esc(global.UI.fmtMoney(m.total_cost || 0))}</td>
                  <td style="text-align:right"><button class="btn btn-ghost btn-xs" data-act="edit-booking" data-id="${m.id}" title="View full cost breakdown">${ic('eye')}</button></td>
                </tr>`; }).join('')}
            </tbody>
          </table>
        </div>` : ''}
        ${entries.length ? `
        <div class="tbl-wrap mt-16">
          <table class="tbl">
            <thead><tr><th>Service Entry</th><th>Staff</th><th>Instrument</th><th>Grant</th><th>Date</th><th style="text-align:right">Qty</th><th>Unit</th><th style="text-align:right">Rate</th><th style="text-align:right">Total</th><th style="text-align:right">Actions</th></tr></thead>
            <tbody>
              ${entries.map((e) => {
                const waived = e.is_cancelled && !e.billing_retained;
                const entryGrantStr = e.grant_id
                  ? global.UI.retiredName(global.DB.grantLabel({ name: e.grant_name, number: e.grant_number }), e.grant_is_retired)
                  : '';
                return `
                <tr class="${e.is_cancelled ? 'row-retired' : ''}">
                  <td class="font-medium small">${esc(e.description)}${e.is_cancelled ? ' ' + global.UI.cancelledEntryBadge(e) : ''}</td>
                  <td class="small">${e.person_name ? esc(global.UI.retiredName(e.person_name, e.person_retired)) : '<span class="faint">—</span>'}</td>
                  <td class="small">${e.instrument_name ? esc(global.UI.retiredName(e.instrument_name, e.instrument_retired)) : '<span class="faint">—</span>'}</td>
                  <td class="small">${entryGrantStr ? esc(entryGrantStr) : '<span class="faint">—</span>'}</td>
                  <td class="mono small faint">${fmt(e.date)}</td>
                  <td class="mono small" style="text-align:right">${esc(e.qty || 0)}</td>
                  <td class="small">${esc(e.unit || '')}</td>
                  <td class="mono small" style="text-align:right">${esc(global.UI.fmtMoney(e.rate || 0))}</td>
                  <td class="mono font-medium" style="text-align:right">${waived ? `<span class="faint" style="text-decoration:line-through">${esc(global.UI.fmtMoney(e.total_cost || 0))}</span>` : esc(global.UI.fmtMoney(e.total_cost || 0))}</td>
                  <td style="text-align:right">
                    <button class="btn btn-ghost btn-xs" data-act="edit-service-entry" data-id="${e.id}"${gate('edit a service entry', 'Edit Entry')}>${ic('edit')}</button>
                    ${e.is_cancelled
                      ? `<button class="btn btn-ghost btn-xs" data-act="se-reinstate" data-id="${e.id}"${gate('reinstate a service entry', 'Reinstate')}>${ic('rocket')}</button>`
                      : `<button class="btn btn-ghost btn-xs" data-act="se-cancel" data-id="${e.id}"${gate('cancel a service entry', 'Cancel Entry')}>${ic('archive')}</button>`}
                  </td>
                </tr>`; }).join('')}
            </tbody>
          </table>
        </div>` : ''}
        ${(!mtgs.length && !entries.length) ? emptyState('tag', 'No bookings or service entries yet', 'Costs from instrument/staff bookings and standalone service entries will appear here once you add one.') : ''}
      </div>
    </div>

    <div class="grid cols-2">
      <!-- Files Card -->
      <div class="card">
        <div class="row mb-8">
          <div class="grow"><span class="card-title">${ic('file')} Files &amp; Attachments</span></div>
          <button class="btn btn-ghost btn-sm" data-act="add-file">${ic('plus')} Add File</button>
        </div>
        <div class="card-body">
          ${files.length ? files.map((f) => {
            const isSafeLink = f.kind === 'link' && global.UI.isSafeUrl(f.path);
            const box = isSafeLink
              ? `<a href="${esc(f.path)}" target="_blank" rel="noopener noreferrer" class="file-link" data-tooltip="${esc(f.path)}">${ic('file')}<span>${esc(f.name)}</span>${ic('external')}</a>`
              : `<span class="file-link file-link-static">${ic('file')}<span>${esc(f.name)}</span></span>`;
            const meta = f.kind === 'upload' ? 'Uploaded File' : (isSafeLink ? esc(f.path) : esc(f.path || ''));
            return `
            <div class="row file-row" style="padding:8px 0;border-bottom:1px solid var(--border);flex-wrap:wrap">
              ${box}
              <div class="grow faint small">${meta} · ${fmt(f.created_at)}</div>
              ${f.kind === 'upload' ? `<button class="btn btn-secondary btn-sm" data-act="download-file" data-id="${f.id}" data-name="${esc(f.name)}">Download</button>` : ''}
              <button class="btn btn-ghost btn-sm" data-act="file-del" data-id="${f.id}" title="Delete File">${ic('trash')}</button>
            </div>`;
          }).join('') : emptyState('file', 'No files linked', 'Attach data files, scripts, or external links.')}
        </div>
      </div>

      <!-- Bookings Card -->
      <div class="card">
        <div class="row mb-8">
          <div class="grow"><span class="card-title">${ic('calendar')} Bookings &amp; Syncs</span></div>
          <button class="btn btn-ghost btn-sm" data-act="add-meeting">${ic('plus')} Add Booking</button>
        </div>
        <div class="card-body">
          ${mtgs.length ? mtgs.map((m) => `
            <div class="meeting-box mb-8 ${m.is_cancelled ? 'row-retired' : ''}">
              <div class="row">
                <span class="font-medium grow">${esc(m.title)}${m.category ? ` <span class="badge primary" style="font-size:10.5px">${esc(m.category)}</span>` : ''}${tagChips(m.tags)}${m.is_cancelled ? ' ' + global.UI.cancelledBadge(m) : ''}</span>
                <span class="faint mono small">${fmt(m.date)}</span>
                <button class="btn btn-ghost btn-sm" data-act="email-attendees" data-id="${m.id}" title="Email Attendees">${ic('mail')}</button>
                <button class="btn btn-ghost btn-sm" data-act="edit-booking" data-id="${m.id}" title="Edit Booking">${ic('edit')}</button>
                ${m.is_cancelled
                  ? `<button class="btn btn-ghost btn-sm" data-act="booking-reinstate" data-id="${m.id}" title="Reinstate — puts it back in the schedule">${ic('rocket')}</button>`
                  : `<button class="btn btn-ghost btn-sm" data-act="meeting-cancel" data-id="${m.id}" title="Cancel — keeps the record, frees the slot">${ic('archive')}</button>`}
              </div>
              ${m.attendees ? `<div class="faint small mt-8"><strong>Attendees:</strong> ${esc(m.attendees)}</div>` : ''}
              ${m.note ? `<div class="small muted mt-8 rte-content">${global.UI.noteHtml(m.note)}</div>` : ''}
              ${m.actions ? `<div class="action-items mt-8"><span class="badge warning font-medium">Actions:</span> ${esc(m.actions)}</div>` : ''}
            </div>`).join('') : emptyState('calendar', 'No bookings recorded', 'Log bookings, consultation notes, and action items.')}
        </div>
      </div>
    </div>`;
  }

  function milestoneRow(m, pid) {
    const now = today();
    const isOverdue = m.due_date && m.due_date < now && m.status !== 'done';
    return `
    <div class="ms" data-ms-id="${m.id}">
      <div class="rail">
        <div class="node ${m.status === 'done' ? 'done' : isOverdue ? 'overdue' : m.status === 'in-progress' ? 'next' : ''} clickable"
             data-act="toggle-ms-status" data-id="${m.id}" title="Click to set status"></div>
        <div class="line"></div>
      </div>
      <div class="body">
        <div class="row" style="flex-wrap:wrap;gap:8px">
          <span class="ttl">${esc(m.name)}</span>
          <div class="grow"></div>
          <span class="badge ${m.status === 'done' ? 'success' : m.status === 'in-progress' ? 'primary' : 'neutral'} clickable"
                data-act="toggle-ms-status" data-id="${m.id}" title="Click to set status">${esc(global.UI.msStatusLabel(m.status))}</span>
          ${isOverdue ? `<span class="badge danger">${esc(global.UI.msStatusLabel('overdue'))}</span>` : ''}
          <button class="btn btn-ghost btn-sm" data-act="edit-milestone" data-id="${m.id}" title="Edit Milestone">${ic('edit')}</button>
          <button class="btn btn-ghost btn-sm" data-act="ms-del" data-id="${m.id}" title="Delete Milestone">${ic('trash')}</button>
        </div>
        <div class="meta mt-8">
          <span class="mono">${fmt(m.due_date)}</span>
          ${m.note ? ' · ' + esc(m.note) : ''}
        </div>
        ${(m.owners || m.instruments) ? `
        <div class="chips mt-8">
          ${m.owners ? `<span class="chip-sm">${ic('users')} ${esc(m.owners)}</span>` : ''}
          ${m.instruments ? `<span class="chip-sm">${ic('cpu')} ${esc(m.instruments)}</span>` : ''}
        </div>` : ''}
      </div>
    </div>`;
  }

  /* ---------------- People ---------------- */
  let peopleFilter = { query: '', type: '', showRetired: false, staffOnly: false };
  function setPeopleFilter(f) {
    peopleFilter = Object.assign(peopleFilter, f);
    global.App.refresh();
  }

  function people() {
    const allRows = global.DB.rows(`
      SELECT pe.*,
             (SELECT COUNT(*) FROM project_people pp JOIN projects p ON p.id = pp.project_id
                WHERE pp.person_id = pe.id AND p.is_archived=0) as proj_count
      FROM people pe
      ORDER BY pe.is_retired, pe.type, pe.name`);
    const retiredCount = allRows.filter((r) => r.is_retired).length;
    const staffCount = allRows.filter((r) => r.is_staff).length;

    const qLower = (peopleFilter.query || '').trim().toLowerCase();
    const rows = allRows.filter((r) => {
      // Retired people are kept out of the everyday view but never deleted — the toggle in the
      // filter bar brings them back into sight (it only appears once there are any).
      if (r.is_retired && !peopleFilter.showRetired) return false;
      if (peopleFilter.staffOnly && !r.is_staff) return false;
      if (peopleFilter.type && r.type !== peopleFilter.type) return false;
      if (qLower) {
        const textToSearch = `${r.name} ${r.type} ${r.organization || ''} ${r.department || ''} ${r.email || ''} ${r.mobile || ''} ${r.work_id || ''} ${r.orcid || ''} ${r.other_id || ''} ${r.note || ''}`.toLowerCase();
        // An ORCID iD is stored with dashes but is found with or without them.
        const dashless = qLower.replace(/-/g, '');
        const orcidFound = !!r.orcid && dashless !== '' && r.orcid.replace(/-/g, '').toLowerCase().includes(dashless);
        if (!textToSearch.includes(qLower) && !orcidFound) return false;
      }
      return true;
    });

    return `
    <div class="card mb-16">
      <div class="filter-bar">
        <div class="search-input-wrap grow">
          <span class="search-icon">${ic('search')}</span>
          <input type="text" class="input search-input" id="people-search" placeholder="Search by name, role, lab, email, phone, or ID..." value="${esc(peopleFilter.query)}" />
        </div>
        <select class="input select-filter" id="people-type-filter" style="width:150px">
          <option value="">All Roles</option>
          ${C.PERSON_TYPES.map((t) => `<option value="${t}" ${peopleFilter.type === t ? 'selected' : ''}>${t}</option>`).join('')}
        </select>
        ${retiredCount ? `<label class="retired-toggle" data-tooltip="Retired people stay on every record they were ever part of"><input type="checkbox" id="people-retired-filter" ${peopleFilter.showRetired ? 'checked' : ''} /> Show retired (${retiredCount})</label>` : ''}
        ${staffCount ? `<label class="retired-toggle" data-tooltip="Billable by the hour on bookings; set on the person's own record"><input type="checkbox" id="people-staff-filter" ${peopleFilter.staffOnly ? 'checked' : ''} /> Facility staff only (${staffCount})</label>` : ''}
        <button class="btn btn-primary" data-act="add-person"${gate('add a person', 'Register a new researcher or staff')}>${ic('plus')} Add Person</button>
      </div>
    </div>
    ${adminNote('Adding, editing and retiring people needs Admin Mode.', 'people-admin-note')}

    <div class="card">
      <div class="row mb-8">
        <div class="grow"><span class="card-title">${ic('users')} People, Labs &amp; Researchers</span></div>
      </div>
      ${!rows.length ? (allRows.length
        ? emptyState('users', 'No matching people', 'Try changing your search or filters.')
        : emptyState('users', 'No people yet', adminOn() ? 'Add Principal Investigators, lab members, and facility technicians.' : 'Add Principal Investigators, lab members, and facility technicians. This needs Admin Mode: turn it on with the switch in the top bar first.')) : `
      <div class="tbl-wrap">
        <table class="tbl">
          <colgroup>
            <col style="width:20%"><col style="width:10%"><col style="width:14%"><col style="width:11%">
            <col style="width:10%"><col style="width:9%"><col style="width:56px"><col style="width:120px">
            <col style="width:78px"><col style="width:110px">
          </colgroup>
          <thead>
            <tr>
              <th>Name</th>
              <th>Role / Position</th>
              <th>Lab / Group / Company</th>
              <th>Department</th>
              <th>Email</th>
              <th>Notes</th>
              <th title="Active projects">Proj.</th>
              <th title="Billable by the hour on bookings; set on the person's own record">Facility Staff</th>
              <th>Rate/hr</th>
              <th style="text-align:right">Actions</th>
            </tr>
          </thead>
          <tbody>
            ${rows.map((r) => `
              <tr class="row-link ${r.is_retired ? 'row-retired' : ''}" data-goto="person" data-id="${r.id}">
                <td class="tbl-name">${esc(r.name)}${r.is_retired ? ' <span class="badge neutral" data-tooltip="Kept for history; not offered for new work">Retired</span>' : ''}</td>
                <td>${typeBadge(r.type, r.is_staff)}</td>
                <td>${r.organization ? `<span class="chip-sm" style="font-weight:600">${esc(r.organization)}</span>` : '<span class="faint small">—</span>'}</td>
                <td>${r.department ? `<span class="chip-sm" style="font-weight:600">${esc(r.department)}</span>` : '<span class="faint small">—</span>'}</td>
                <td class="muted small tbl-email" title="${esc(r.email || '')}">${esc(r.email || '—')}</td>
                <td class="faint small">${esc(r.note || '—')}</td>
                <td><span class="badge primary" title="${r.proj_count} active project${r.proj_count === 1 ? '' : 's'}">${r.proj_count}</span></td>
                <td>${r.is_staff ? `<span class="badge success" data-tooltip="Facility Staff — billable by the hour on bookings">${ic('check')}</span>` : '<span class="faint small">—</span>'}</td>
                <td class="mono small">${r.is_staff ? esc(global.UI.fmtMoney(r.rate || 0)) : '—'}</td>
                <td style="text-align:right;white-space:nowrap">
                  <button class="btn btn-ghost btn-xs" data-goto="person" data-id="${r.id}" title="Open Profile">${ic('chevron')}</button>
                  <button class="btn btn-ghost btn-xs" data-act="edit-person" data-id="${r.id}"${gate('edit a person', 'Edit Person')}>${ic('edit')}</button>
                  ${r.is_retired
                    ? `<button class="btn btn-ghost btn-xs" data-act="restore-person" data-id="${r.id}"${gate('restore a person', 'Restore — make available for new work again')}>${ic('rocket')}</button>`
                    : `<button class="btn btn-ghost btn-xs" data-act="retire-person" data-id="${r.id}"${gate('retire or delete a person', 'Retire — keeps every record they appear on')}>${ic('archive')}</button>`}
                </td>
              </tr>`).join('')}
          </tbody>
        </table>
      </div>`}
    </div>`;
  }

  /* ---------------- Person detail (#47) ----------------
     Mirrors projectDetail's shape (header card, then a run of per-topic cards) but for one
     person: their own details, the projects they're on (as PI or team member), the bookings
     they were involved in, as an attendee or as the facility staff who ran them (newest first,
     cancelled ones kept and marked — same rule as Project
     Costs), their instrument training records, and an Activity Certificate export. */
  function personDetail(id) {
    const p = global.DB.row('SELECT * FROM people WHERE id=?', [id]);
    if (!p) return emptyState('users', 'Person not found', 'This person may have been deleted.');

    const dv = (v) => (v ? esc(v) : '—');

    const projectRows = global.DB.rows(`
      SELECT p.id, p.code, p.title, p.status, p.is_archived,
             CASE WHEN p.pi_id=? THEN 'PI' ELSE COALESCE(pp.role,'') END AS role
      FROM projects p
      LEFT JOIN project_people pp ON pp.project_id=p.id AND pp.person_id=?
      WHERE p.pi_id=? OR pp.person_id IS NOT NULL
      ORDER BY p.is_archived, p.title`, [p.id, p.id, p.id]);

    const activity = global.DB.rows(`
      SELECT m.id, m.title, m.date, m.start_time, m.end_time, m.category, m.is_cancelled, m.billing_retained, m.project_id, pr.title AS project_title,
             (SELECT GROUP_CONCAT(i.name || CASE WHEN i.is_retired THEN ' (Retired)' ELSE '' END, ', ') FROM meeting_instruments mi JOIN instruments i ON i.id=mi.instrument_id WHERE mi.meeting_id=m.id) AS instruments
      FROM meetings m
      LEFT JOIN projects pr ON pr.id=m.project_id
      WHERE EXISTS (SELECT 1 FROM meeting_people mp WHERE mp.meeting_id=m.id AND mp.person_id=?)
         OR EXISTS (SELECT 1 FROM meeting_staff ms WHERE ms.meeting_id=m.id AND ms.person_id=?)
      ORDER BY m.date DESC, ${global.DB.timeOrder('m.start_time')} DESC, m.id DESC
      LIMIT 25`, [p.id, p.id]);

    const training = global.DB.listPersonTraining(p.id);

    return `
    <div class="card mb-16">
      <div class="row" style="align-items:flex-start;flex-wrap:wrap;gap:12px">
        <div class="grow">
          <div class="row" style="gap:10px;flex-wrap:wrap">
            <span class="project-title">${esc(global.UI.retiredName(p.name, p.is_retired))}</span>
            ${typeBadge(p.type, p.is_staff)}
          </div>
        </div>
        <div class="row" style="gap:8px;flex-wrap:wrap">
          <button class="btn btn-secondary btn-sm" data-goto="people">Back to People</button>
          <button class="btn btn-primary btn-sm" data-act="edit-person" data-id="${p.id}"${gate('edit a person')}>Edit Person</button>
        </div>
      </div>
    </div>

    <!-- Personal Details Card -->
    <div class="card mb-16">
      <div class="row mb-8"><div class="grow"><span class="card-title">${ic('user')} Personal Details</span></div></div>
      <div class="card-body">
        <div class="metadata-grid">
          <div class="meta-item"><span class="meta-label">Full Name:</span> <span class="meta-val">${dv(p.name)}</span></div>
          <div class="meta-item"><span class="meta-label">Email:</span> <span class="meta-val">${dv(p.email)}</span></div>
          <div class="meta-item"><span class="meta-label">Mobile:</span> <span class="meta-val">${dv(p.mobile)}</span></div>
          <div class="meta-item"><span class="meta-label">Work ID:</span> <span class="meta-val">${dv(p.work_id)}</span></div>
          <div class="meta-item"><span class="meta-label">ORCID iD:</span> <span class="meta-val">${dv(p.orcid)}</span></div>
          <div class="meta-item"><span class="meta-label">Other ID:</span> <span class="meta-val">${dv(p.other_id)}</span></div>
          <div class="meta-item"><span class="meta-label">Lab / Group / Company:</span> <span class="meta-val">${dv(p.organization)}</span></div>
          <div class="meta-item"><span class="meta-label">Department:</span> <span class="meta-val">${dv(p.department)}</span></div>
          <div class="meta-item"><span class="meta-label">Campus:</span> <span class="meta-val">${dv(p.campus)}</span></div>
          ${p.is_staff ? `<div class="meta-item"><span class="meta-label">Rate/hr:</span> <span class="meta-val">${esc(global.UI.fmtMoney(p.rate || 0))}</span></div>` : ''}
          <div class="meta-item" style="grid-column: span 2"><span class="meta-label">Notes:</span> <span class="meta-val">${dv(p.note)}</span></div>
        </div>
      </div>
    </div>

    <!-- Projects Card -->
    <div class="card mb-16">
      <div class="row mb-8"><div class="grow"><span class="card-title">${ic('folder')} Projects</span></div></div>
      <div class="card-body">
        ${projectRows.length ? `
        <div class="tbl-wrap">
          <table class="tbl">
            <thead><tr><th>Code</th><th>Title</th><th>Role</th><th>Status</th></tr></thead>
            <tbody>
              ${projectRows.map((r) => `
                <tr class="row-link ${r.is_archived ? 'row-retired' : ''}" data-goto="project" data-id="${r.id}">
                  <td class="mono small">${esc(r.code)}</td>
                  <td class="font-medium small">${esc(r.title)}</td>
                  <td class="small">${dv(r.role)}</td>
                  <td>${statusBadge(r.status)}${r.is_archived ? ' <span class="badge neutral">Archived</span>' : ''}</td>
                </tr>`).join('')}
            </tbody>
          </table>
        </div>` : emptyState('folder', 'No projects yet', 'Projects this person is part of will appear here.')}
      </div>
    </div>

    <!-- Recent Activity Card -->
    <div class="card mb-16">
      <div class="row mb-8"><div class="grow"><span class="card-title">${ic('calendar')} Recent Activity</span></div></div>
      <div class="card-body">
        ${activity.length ? `
        <div class="tbl-wrap">
          <table class="tbl">
            <thead><tr><th>Date</th><th>Time</th><th>Title</th><th>Project</th><th>Instruments</th><th>Status</th></tr></thead>
            <tbody>
              ${activity.map((m) => `
                <tr class="${m.is_cancelled ? 'row-retired' : ''}">
                  <td class="mono small">${fmt(m.date)}</td>
                  <td class="mono small faint">${m.start_time ? tl(m.start_time) + (m.end_time ? '–' + tl(m.end_time) : '') : '—'}</td>
                  <td class="small font-medium">${esc(m.title)}</td>
                  <td class="small">${m.project_title ? esc(m.project_title) : 'Facility-wide'}</td>
                  <td class="faint small">${m.instruments ? esc(m.instruments) : '—'}</td>
                  <td>${m.is_cancelled ? global.UI.cancelledBadge(m) : '—'}</td>
                </tr>`).join('')}
            </tbody>
          </table>
        </div>
        <div class="faint small mt-8">Showing the 25 most recent bookings this person attended or ran as facility staff. Cancelled bookings are kept and marked.</div>`
        : emptyState('calendar', 'No bookings yet', 'Bookings this person attends or runs as facility staff will show up here.')}
      </div>
    </div>

    <!-- Instrument Training Card -->
    <div class="card mb-16">
      <div class="row mb-8">
        <div class="grow"><span class="card-title">${ic('cpu')} Instrument Training</span></div>
        ${p.is_retired ? '' : `<button class="btn btn-primary btn-sm" data-act="training-add" data-person-id="${p.id}"${gate('add a training record')}>${ic('plus')} Add Training</button>`}
      </div>
      <div class="card-body">
        ${training.length ? `
        <div class="tbl-wrap">
          <table class="tbl">
            <thead><tr><th>Instrument</th><th>Level</th><th>Trained On</th><th>Trainer</th><th>Expires On</th><th>Note</th><th style="text-align:right">Actions</th></tr></thead>
            <tbody>
              ${training.map((rec) => {
                const status = global.DB.trainingStatusOn(rec, global.UI.today());
                const statusBadge = status === 'expired' ? ' <span class="badge warning">Expired</span>'
                  : status === 'pending' ? ' <span class="badge neutral">Not Yet Valid</span>' : '';
                return `
                <tr>
                  <td class="small font-medium">${esc(global.UI.retiredName(rec.instrument_name, rec.instrument_retired))}</td>
                  <td><span class="badge primary">${esc(rec.level)}</span></td>
                  <td class="mono small faint">${fmt(rec.trained_on)}</td>
                  <td class="small">${rec.trainer_name ? esc(global.UI.retiredName(rec.trainer_name, rec.trainer_retired)) : '—'}</td>
                  <td class="mono small faint">${rec.expires_on ? fmt(rec.expires_on) : 'No expiry'}${statusBadge}</td>
                  <td class="faint small">${dv(rec.note)}</td>
                  <td style="text-align:right;white-space:nowrap">
                    <button class="btn btn-ghost btn-xs" data-act="training-edit" data-id="${rec.id}"${gate('edit a training record', 'Edit Training Record')}>${ic('edit')}</button>
                    <button class="btn btn-ghost btn-xs" data-act="training-del" data-id="${rec.id}"${gate('remove a training record', 'Remove Training Record')}>${ic('trash')}</button>
                  </td>
                </tr>`; }).join('')}
            </tbody>
          </table>
        </div>` : emptyState('cpu', 'No training records yet', 'Add the instruments this person has been trained to use.')}
      </div>
    </div>

    <!-- Activity Certificate Card -->
    <div class="card mb-16">
      <div class="row mb-8"><div class="grow"><span class="card-title">${ic('file')} Activity Certificate</span></div></div>
      <div class="card-body">
        <div class="row" style="gap:12px;flex-wrap:wrap;align-items:flex-end">
          <div>
            <label class="faint small" for="cert-from">From</label>
            <input type="date" class="input" id="cert-from" value="${global.UI.ymd(new Date(new Date().getFullYear(), 0, 1))}">
          </div>
          <div>
            <label class="faint small" for="cert-to">To</label>
            <input type="date" class="input" id="cert-to" value="${global.UI.today()}">
          </div>
          <button class="btn btn-secondary" data-act="export-activity-certificate" data-id="${p.id}">${ic('file')} Export Activity Certificate</button>
        </div>
        <div class="faint small mt-8">Exports this person's details, training records and the bookings they attended or ran as facility staff in the range as a spreadsheet.</div>
      </div>
    </div>`;
  }

  /* ---------------- Instruments ---------------- */
  let instrumentFilter = { query: '', status: '', kind: '', showRetired: false };
  function setInstrumentFilter(f) {
    instrumentFilter = Object.assign(instrumentFilter, f);
    global.App.refresh();
  }

  function instruments() {
    const rawRows = global.DB.rows(`
      SELECT i.*,
             (SELECT COUNT(*) FROM project_instruments pi JOIN projects p ON p.id = pi.project_id
                WHERE pi.instrument_id = i.id AND p.is_archived=0) as proj_count,
             (SELECT GROUP_CONCAT(pe.name || CASE WHEN pe.is_retired THEN ' (Retired)' ELSE '' END, ', ')
                FROM instrument_staff ist JOIN people pe ON pe.id = ist.person_id
                WHERE ist.instrument_id = i.id) as supervisors
      FROM instruments i
      ORDER BY i.is_retired, i.name`);
    // Trained Users: one shared rule with Reports' stewardship card (DB.trainedUserCountsAsOf) —
    // NULL trained_on means "no start restriction", same as trainingActiveOn — rather than a
    // second, drifted inline subquery (see reports.js's loadTrainedUserCounts for the same
    // `.find(...) || {trained_users: 0}` annotation pattern).
    const trainedByInstrument = new Map(global.DB.trainedUserCountsAsOf(global.UI.today()).map((r) => [r.instrument_id, r.trained_users]));
    const allRows = rawRows.map((r) => Object.assign({}, r, { trained_users: trainedByInstrument.get(r.id) || 0 }));
    const retiredCount = allRows.filter((r) => r.is_retired).length;

    const qLower = (instrumentFilter.query || '').trim().toLowerCase();
    const rows = allRows.filter((r) => {
      // Decommissioned instruments stay on every booking that used them; hidden here by default.
      if (r.is_retired && !instrumentFilter.showRetired) return false;
      if (instrumentFilter.status && r.status !== instrumentFilter.status) return false;
      if (instrumentFilter.kind && r.kind !== instrumentFilter.kind) return false;
      if (qLower) {
        const textToSearch = `${r.name} ${r.kind || ''} ${r.status || ''} ${r.location || ''} ${r.note || ''} ${r.supervisors || ''}`.toLowerCase();
        if (!textToSearch.includes(qLower)) return false;
      }
      return true;
    });

    return `
    <div class="card mb-16">
      <div class="filter-bar">
        <div class="search-input-wrap grow">
          <span class="search-icon">${ic('search')}</span>
          <input type="text" class="input search-input" id="inst-search" placeholder="Search by name, modality, or notes..." value="${esc(instrumentFilter.query)}" />
        </div>
        <select class="input select-filter" id="inst-status-filter" style="width:140px">
          <option value="">All Statuses</option>
          ${C.INSTRUMENT_STATUS.map((s) => `<option value="${s}" ${instrumentFilter.status === s ? 'selected' : ''}>${s}</option>`).join('')}
        </select>
        <select class="input select-filter" id="inst-kind-filter" style="width:150px">
          <option value="">All Modalities</option>
          ${C.MODALITY.map((m) => `<option value="${m}" ${instrumentFilter.kind === m ? 'selected' : ''}>${m}</option>`).join('')}
        </select>
        ${retiredCount ? `<label class="retired-toggle" data-tooltip="Retired instruments stay on every booking they were used for"><input type="checkbox" id="inst-retired-filter" ${instrumentFilter.showRetired ? 'checked' : ''} /> Show retired (${retiredCount})</label>` : ''}
        <button class="btn btn-primary" data-act="add-instrument"${gate('add an instrument')}>${ic('plus')} Add Instrument</button>
      </div>
    </div>
    ${adminNote('Adding, editing and retiring instruments needs Admin Mode.', 'instruments-admin-note')}

    <div class="card">
      <div class="row mb-8">
        <div class="grow"><span class="card-title">${ic('cpu')} Core Instruments</span></div>
      </div>
      ${!rows.length ? (allRows.length
        ? emptyState('cpu', 'No matching instruments', 'Try changing your search or filters.')
        : emptyState('cpu', 'No instruments yet', adminOn() ? 'Add microscopes, cytometers, or analysis workstations.' : 'Add microscopes, cytometers, or analysis workstations. This needs Admin Mode: turn it on with the switch in the top bar first.')) : `
      <div class="tbl-wrap">
        <table class="tbl">
          <colgroup>
            <col style="width:18%"><col style="width:10%"><col style="width:7%"><col style="width:9%">
            <col style="width:11%"><col style="width:11%"><col style="width:6%"><col style="width:6%"><col style="width:6%"><col style="width:6%"><col style="width:78px">
          </colgroup>
          <thead><tr><th>Instrument Name</th><th>Modality / Kind</th><th>Status</th><th>Location</th><th>Config Notes</th><th>Supervisor(s)</th><th title="People with a training record valid today">Trained Users</th><th>Cost</th><th>Unit</th><th title="Active projects">Active Projects</th><th style="text-align:right">Actions</th></tr></thead>
          <tbody>
            ${rows.map((r) => `
              <tr class="row-link ${r.is_retired ? 'row-retired' : ''}" data-goto="instrument" data-id="${r.id}">
                <td class="tbl-name">${esc(r.name)}${r.is_retired ? ' <span class="badge neutral" data-tooltip="Kept for history; not offered for new bookings">Retired</span>' : ''}</td>
                <td class="muted small">${esc(r.kind || '—')}</td>
                <td><span class="badge ${r.status === 'Available' ? 'success' : r.status === 'In-use' ? 'primary' : r.status === 'Down' ? 'danger' : 'warning'}">${esc(r.status)}</span></td>
                <td class="faint small">${esc(r.location || '—')}</td>
                <td class="faint small">${esc(r.note || '—')}</td>
                <td class="faint small">${esc(r.supervisors || '—')}</td>
                <td><span class="badge neutral">${r.trained_users}</span></td>
                <td class="mono small">${esc(global.UI.fmtMoney(r.cost || 0))}</td>
                <td class="muted small">${esc(global.UI.unitLabel(r.cost_unit || 'time'))}</td>
                <td><span class="badge neutral">${r.proj_count} project${r.proj_count === 1 ? '' : 's'}</span></td>
                <td style="text-align:right;white-space:nowrap">
                  <button class="btn btn-ghost btn-xs" data-goto="instrument" data-id="${r.id}" title="Open Profile">${ic('chevron')}</button>
                  <button class="btn btn-ghost btn-xs" data-act="edit-instrument" data-id="${r.id}"${gate('edit an instrument', 'Edit Instrument')}>${ic('edit')}</button>
                  ${r.is_retired
                    ? `<button class="btn btn-ghost btn-xs" data-act="restore-instrument" data-id="${r.id}"${gate('restore an instrument', 'Restore — make available for new bookings again')}>${ic('rocket')}</button>`
                    : `<button class="btn btn-ghost btn-xs" data-act="retire-instrument" data-id="${r.id}"${gate('retire or delete an instrument', 'Retire — keeps every booking it appears on')}>${ic('archive')}</button>`}
                </td>
              </tr>`).join('')}
          </tbody>
        </table>
      </div>`}
    </div>`;
  }

  // Booking duration as "1h 30m", built on the same UI.hoursBetween minute math the cost
  // calculator and Reports use — never a second copy of the arithmetic (CLAUDE.md).
  function durationLabel(start, end) {
    const h = global.UI.hoursBetween(start, end);
    if (!h) return '—';
    const H = Math.floor(h), M = Math.round((h - H) * 60);
    return H + 'h ' + M + 'm';
  }

  // Plain-text preview of a booking note for a table cell, clipped to 80 chars with a full-text
  // tooltip. Works from the stored string directly rather than
  // through UI.noteHtml: the output is escaped text, so no sanitizer is needed, and
  // UI.sanitizeHtml needs a real DOMParser, which the unit-test DOM stub does not have.
  // Rich-text notes (a small HTML subset) have their tags stripped and entities decoded;
  // legacy plain-text notes are used as they are.
  function notePreview(note) {
    const raw = String(note || '');
    const full = raw
      .replace(/<[^>]*>/g, ' ')
      .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!full) return '—';
    return `<span title="${esc(full)}">${esc(full.length > 80 ? full.slice(0, 79) + '…' : full)}</span>`;
  }

  function instrumentDetail(id) {
    const i = global.DB.row('SELECT * FROM instruments WHERE id=?', [id]);
    if (!i) return emptyState('cpu', 'Instrument not found', 'This instrument may have been deleted.');

    const dv = (v) => (v ? esc(v) : '—');
    const dvUnit = (n, unit) => (n ? `${esc(n)} ${unit}` : '—');

    const supervisors = global.DB.row(`
      SELECT GROUP_CONCAT(pe.name || CASE WHEN pe.is_retired THEN ' (Retired)' ELSE '' END, ', ') AS names
      FROM instrument_staff ist JOIN people pe ON pe.id = ist.person_id
      WHERE ist.instrument_id = ?`, [i.id]).names;

    // Utilization: bookings / hours / line charges come from the same aggregation the Reports
    // screen renders (CLAUDE.md "Reports: aggregation lives in one place"). Distinct users is a
    // direct query here: Reports computes the same figure inside computeStewardshipRows (grouped
    // by supervisor, via loadAttendeeLines), which is too heavy for one profile — this query must
    // keep the same rule as that one: attendees of this instrument's non-cancelled bookings.
    function utilTile(from, to, prefix) {
      const facts = global.Reports.makeFacts(from, to);
      const r = global.Reports.computeInstrumentRows(from, to, facts).rows.find((x) => x.id === i.id)
        || { bookings: 0, hours: 0, revenue: 0 };
      const users = global.DB.row(`
        SELECT COUNT(DISTINCT mp.person_id) AS n
        FROM meetings m
        JOIN meeting_instruments mi ON mi.meeting_id=m.id
        JOIN meeting_people mp ON mp.meeting_id=m.id
        WHERE mi.instrument_id=? AND m.is_cancelled=0 AND m.date>=? AND m.date<=?`, [i.id, from, to]).n;
      return `
        <div class="card stat" data-tile="${prefix}-bookings" data-value="${esc(r.bookings)}"><span class="n">${r.bookings}</span><span class="l">Bookings</span></div>
        <div class="card stat" data-tile="${prefix}-hours" data-value="${esc(r.hours)}"><span class="n">${Math.round(r.hours * 100) / 100}</span><span class="l">Booked Hours</span></div>
        <div class="card stat" data-tile="${prefix}-users" data-value="${esc(users)}"><span class="n">${users}</span><span class="l">Distinct Users</span></div>
        <div class="card stat" data-tile="${prefix}-charges" data-value="${esc(r.revenue)}"><span class="n">${esc(global.UI.fmtMoney(r.revenue))}</span><span class="l">Line Charges</span></div>`;
    }
    // Whole calendar month / year, exactly the ranges the Reports screen's "This Month" and
    // "This Year" presets use (see setPreset in reports.js), so the two screens agree on the
    // same labels. Local-calendar dates via UI.ymd — never toISOString.
    const now = new Date();
    const monthFrom = global.UI.ymd(new Date(now.getFullYear(), now.getMonth(), 1));
    const monthTo = global.UI.ymd(new Date(now.getFullYear(), now.getMonth() + 1, 0));
    const yearFrom = global.UI.ymd(new Date(now.getFullYear(), 0, 1));
    const yearTo = global.UI.ymd(new Date(now.getFullYear(), 11, 31));

    // Attendee and assisting-staff name lists, shared by the two booking queries below.
    const usersAssistedSql = `
             (SELECT GROUP_CONCAT(pe.name || CASE WHEN pe.is_retired THEN ' (Retired)' ELSE '' END, ', ')
                FROM meeting_people mp JOIN people pe ON pe.id = mp.person_id WHERE mp.meeting_id = m.id) AS users,
             (SELECT GROUP_CONCAT(pe.name || CASE WHEN pe.is_retired THEN ' (Retired)' ELSE '' END, ', ')
                FROM meeting_staff ms JOIN people pe ON pe.id = ms.person_id WHERE ms.meeting_id = m.id) AS assisted`;

    const upcoming = global.DB.rows(`
      SELECT m.id, m.title, m.date, m.start_time, m.end_time, ${usersAssistedSql}
      FROM meetings m
      JOIN meeting_instruments mi ON mi.meeting_id=m.id
      WHERE mi.instrument_id=? AND m.is_cancelled=0 AND m.date>=? AND m.date<=?
      ORDER BY m.date, ${global.DB.timeOrder('m.start_time')}, m.id`, [i.id, today(), global.UI.todayPlusDays(14)]);

    const activity = global.DB.rows(`
      SELECT m.id, m.title, m.date, m.start_time, m.end_time, m.note, m.is_cancelled, m.billing_retained, ${usersAssistedSql}
      FROM meetings m
      JOIN meeting_instruments mi ON mi.meeting_id=m.id
      WHERE mi.instrument_id=? AND m.date<?
      ORDER BY m.date DESC, ${global.DB.timeOrder('m.start_time')} DESC, m.id DESC
      LIMIT 25`, [i.id, today()]);

    const training = global.DB.listInstrumentTraining(i.id);

    const projectRows = global.DB.rows(`
      SELECT p.id, p.code, p.title, p.status, p.is_archived
      FROM project_instruments pi JOIN projects p ON p.id=pi.project_id
      WHERE pi.instrument_id=? ORDER BY p.is_archived, p.title`, [i.id]);

    const statusCls = i.status === 'Available' ? 'success' : i.status === 'In-use' ? 'primary' : i.status === 'Down' ? 'danger' : 'warning';

    return `
    <div class="card mb-16">
      <div class="row" style="align-items:flex-start;flex-wrap:wrap;gap:12px">
        <div class="grow">
          <div class="row" style="gap:10px;flex-wrap:wrap">
            <span class="project-title">${esc(global.UI.retiredName(i.name, i.is_retired))}</span>
            ${i.kind ? `<span class="chip-sm">${esc(i.kind)}</span>` : ''}
            <span class="badge ${statusCls}">${esc(i.status)}</span>
          </div>
        </div>
        <div class="row" style="gap:8px;flex-wrap:wrap">
          <button class="btn btn-secondary btn-sm" data-goto="instruments">Back to Instruments</button>
          ${!i.is_retired ? `<button class="btn btn-mint btn-sm" data-act="new-booking" data-date="${today()}" data-inst="${i.id}">${ic('calendar')} New Booking</button>` : ''}
          <button class="btn btn-primary btn-sm" data-act="edit-instrument" data-id="${i.id}"${gate('edit an instrument')}>Edit Instrument</button>
        </div>
      </div>
    </div>

    <!-- Utilization Card -->
    <div class="card mb-16">
      <div class="row mb-8"><div class="grow"><span class="card-title">${ic('target')} Utilization</span></div></div>
      <div class="card-body">
        <div class="faint small mb-8">This Month</div>
        <div class="grid cols-4 mb-16">${utilTile(monthFrom, monthTo, 'month')}</div>
        <div class="faint small mb-8">This Year</div>
        <div class="grid cols-4 mb-16">${utilTile(yearFrom, yearTo, 'year')}</div>
        <div class="faint small">Whole calendar month and year, the same ranges as the Reports screen's This Month / This Year. Cancelled bookings are excluded from bookings, hours and distinct users. Line Charges follows the cancellation rule used everywhere else (a cancelled booking's charge counts only if it was retained) and is the raw instrument-charge line for each booking, before that booking's discount, overhead and tax — so it will not match a project's Total Cost.</div>
      </div>
    </div>

    <!-- Details Card -->
    <div class="card mb-16">
      <div class="row mb-8"><div class="grow"><span class="card-title">${ic('cpu')} Details</span></div></div>
      <div class="card-body">
        <div class="metadata-grid">
          <div class="meta-item"><span class="meta-label">Modality / Kind:</span> <span class="meta-val">${dv(i.kind)}</span></div>
          <div class="meta-item"><span class="meta-label">Status:</span> <span class="meta-val">${dv(i.status)}</span></div>
          <div class="meta-item"><span class="meta-label">Location:</span> <span class="meta-val">${dv(i.location)}</span></div>
          <div class="meta-item"><span class="meta-label">Cost:</span> <span class="meta-val">${esc(global.UI.fmtMoney(i.cost || 0))}</span></div>
          <div class="meta-item"><span class="meta-label">Billed Per:</span> <span class="meta-val">${esc(global.UI.unitLabel(i.cost_unit || 'time'))}</span></div>
          <div class="meta-item"><span class="meta-label">Min Duration:</span> <span class="meta-val">${dvUnit(i.min_duration_mins, 'min')}</span></div>
          <div class="meta-item"><span class="meta-label">Max Duration:</span> <span class="meta-val">${dvUnit(i.max_duration_mins, 'min')}</span></div>
          <div class="meta-item"><span class="meta-label">Min Gap:</span> <span class="meta-val">${dvUnit(i.min_gap_mins, 'min')}</span></div>
          <div class="meta-item"><span class="meta-label">Min Notice:</span> <span class="meta-val">${dvUnit(i.min_notice_hours, 'h')}</span></div>
          <div class="meta-item"><span class="meta-label">Supervisors:</span> <span class="meta-val">${supervisors ? esc(supervisors) : '—'}</span></div>
          <div class="meta-item" style="grid-column: span 2"><span class="meta-label">Config Notes:</span> <span class="meta-val">${dv(i.note)}</span></div>
        </div>
      </div>
    </div>

    <!-- Upcoming Bookings Card -->
    <div class="card mb-16">
      <div class="row mb-8"><div class="grow"><span class="card-title">${ic('calendar')} Upcoming Bookings</span></div></div>
      <div class="card-body">
        ${upcoming.length ? `
        <div class="tbl-wrap">
          <table class="tbl">
            <thead><tr><th>Date</th><th>Time</th><th>Title</th><th>User</th><th>Assisted</th></tr></thead>
            <tbody>
              ${upcoming.map((m) => `
                <tr class="row-link" data-act="edit-booking" data-id="${m.id}">
                  <td class="mono small">${fmt(m.date)}</td>
                  <td class="mono small faint">${m.start_time ? tl(m.start_time) + (m.end_time ? '–' + tl(m.end_time) : '') : '—'}</td>
                  <td class="small font-medium">${esc(m.title)}</td>
                  <td class="small">${m.users ? esc(m.users) : '—'}</td>
                  <td class="faint small">${m.assisted ? esc(m.assisted) : '—'}</td>
                </tr>`).join('')}
            </tbody>
          </table>
        </div>` : emptyState('calendar', 'Nothing booked in the next 14 days', 'Upcoming bookings on this instrument will appear here.')}
      </div>
    </div>

    <!-- Recent Activity Card -->
    <div class="card mb-16">
      <div class="row mb-8"><div class="grow"><span class="card-title">${ic('calendar')} Recent Activity</span></div></div>
      <div class="card-body">
        ${activity.length ? `
        <div class="tbl-wrap">
          <table class="tbl">
            <thead><tr><th>User</th><th>Date</th><th>Start–End</th><th>Duration</th><th>Assisted</th><th>Notes</th><th>Status</th></tr></thead>
            <tbody>
              ${activity.map((m) => `
                <tr class="${m.is_cancelled ? 'row-retired' : ''}">
                  <td class="small">${m.users ? esc(m.users) : '—'}</td>
                  <td class="mono small">${fmt(m.date)}</td>
                  <td class="mono small faint">${m.start_time ? tl(m.start_time) + (m.end_time ? '–' + tl(m.end_time) : '') : '—'}</td>
                  <td class="mono small faint">${durationLabel(m.start_time, m.end_time)}</td>
                  <td class="faint small">${m.assisted ? esc(m.assisted) : '—'}</td>
                  <td class="faint small">${notePreview(m.note)}</td>
                  <td>${m.is_cancelled ? global.UI.cancelledBadge(m) : '—'}</td>
                </tr>`).join('')}
            </tbody>
          </table>
        </div>
        <div class="faint small mt-8">Showing the 25 most recent past bookings on this instrument; today's sessions are listed under Upcoming Bookings. Cancelled bookings are kept and marked.</div>`
        : emptyState('calendar', 'No bookings yet', 'Bookings on this instrument will show up here.')}
      </div>
    </div>

    <!-- Trained Users Card -->
    <div class="card mb-16">
      <div class="row mb-8"><div class="grow"><span class="card-title">${ic('cpu')} Trained Users</span></div></div>
      <div class="card-body">
        ${training.length ? `
        <div class="tbl-wrap">
          <table class="tbl">
            <thead><tr><th>Person</th><th>Level</th><th>Trained On</th><th>Trainer</th><th>Expires On</th></tr></thead>
            <tbody>
              ${training.map((rec) => {
                const status = global.DB.trainingStatusOn(rec, global.UI.today());
                const statusBadgeHtml = status === 'expired' ? ' <span class="badge warning">Expired</span>'
                  : status === 'pending' ? ' <span class="badge neutral">Not Yet Valid</span>' : '';
                return `
                <tr>
                  <td class="row-link small font-medium" data-goto="person" data-id="${esc(rec.person_id)}">${esc(global.UI.retiredName(rec.person_name, rec.person_retired))}</td>
                  <td><span class="badge primary">${esc(rec.level)}</span></td>
                  <td class="mono small faint">${fmt(rec.trained_on)}</td>
                  <td class="small">${rec.trainer_name ? esc(global.UI.retiredName(rec.trainer_name, rec.trainer_retired)) : '—'}</td>
                  <td class="mono small faint">${rec.expires_on ? fmt(rec.expires_on) : 'No expiry'}${statusBadgeHtml}</td>
                </tr>`; }).join('')}
            </tbody>
          </table>
        </div>` : emptyState('cpu', 'No trained users yet', 'Training records are added from a person\'s profile.')}
      </div>
    </div>

    <!-- Projects Card -->
    <div class="card mb-16">
      <div class="row mb-8"><div class="grow"><span class="card-title">${ic('folder')} Projects</span></div></div>
      <div class="card-body">
        ${projectRows.length ? `
        <div class="tbl-wrap">
          <table class="tbl">
            <thead><tr><th>Code</th><th>Title</th><th>Status</th></tr></thead>
            <tbody>
              ${projectRows.map((r) => `
                <tr class="row-link ${r.is_archived ? 'row-retired' : ''}" data-goto="project" data-id="${r.id}">
                  <td class="mono small">${esc(r.code)}</td>
                  <td class="font-medium small">${esc(r.title)}</td>
                  <td>${statusBadge(r.status)}${r.is_archived ? ' <span class="badge neutral">Archived</span>' : ''}</td>
                </tr>`).join('')}
            </tbody>
          </table>
        </div>` : emptyState('folder', 'No projects yet', 'Projects this instrument is assigned to will appear here.')}
      </div>
    </div>`;
  }

  /* ---------------- Calendar (Month grid + Week hourly view + per-instrument Timeline) ---------------- */
  let calOffset = 0; // Month mode: whole months. Week/Timeline mode: whole weeks. Reset on mode switch.
  let calMode = 'month'; // 'month' | 'week' | 'timeline'
  function navCalendar(delta) { calOffset += delta; global.App.refresh(); }
  function calToday() { calOffset = 0; global.App.refresh(); }
  function setCalMode(mode) {
    if (mode !== 'month' && mode !== 'week' && mode !== 'timeline') return;
    // calOffset's unit changes (months <-> weeks) when the mode changes, so a stale offset from
    // the other mode would jump to the wrong month/week — reset it whenever the mode actually flips.
    // Week and Timeline share the same unit (whole weeks), so hopping directly between those two
    // keeps whatever week you were looking at instead of jumping back to the current one.
    const sameUnit = (a, b) => (a === 'week' || a === 'timeline') && (b === 'week' || b === 'timeline');
    if (mode !== calMode && !sameUnit(mode, calMode)) calOffset = 0;
    calMode = mode;
    global.App.refresh();
  }

  // Shared toolbar for all three calendar renderers: Month/Week/Timeline toggle + prev/today/next.
  function calToolbarHtml(label, unitLabel) {
    return `
      <div class="row mb-8">
        <div class="grow"><span class="card-title">${ic('calendar')} ${label}</span></div>
        <div class="row" style="gap:6px;flex-wrap:wrap">
          <button class="btn ${calMode === 'month' ? 'btn-primary' : 'btn-secondary'} btn-sm" data-act="cal-mode" data-mode="month">Month</button>
          <button class="btn ${calMode === 'week' ? 'btn-primary' : 'btn-secondary'} btn-sm" data-act="cal-mode" data-mode="week">Week</button>
          <button class="btn ${calMode === 'timeline' ? 'btn-primary' : 'btn-secondary'} btn-sm" data-act="cal-mode" data-mode="timeline">Timeline</button>
          <button class="btn btn-secondary btn-sm" data-act="cal-prev" data-tooltip="Previous ${unitLabel}">${ic('chevron-left')} Prev</button>
          <button class="btn btn-secondary btn-sm" data-act="cal-today" data-tooltip="Jump back to the current ${unitLabel}">Today</button>
          <button class="btn btn-secondary btn-sm" data-act="cal-next" data-tooltip="Next ${unitLabel}">Next ${ic('chevron-right')}</button>
          <button class="btn btn-secondary btn-sm" data-act="open-today-modal" data-tooltip="Expand Today's Agenda &amp; Milestones">${ic('clock')} Agenda</button>
        </div>
      </div>`;
  }

  // Monday..Sunday of (today + calOffset weeks) as local-midnight Date objects. Shared by Week
  // mode and the Timeline (both are week-unit views over the same offset) so there's one date
  // computation to keep right — see UI.ymd/issue #14 on why this never touches toISOString().
  function calWeekDays() {
    const now = new Date();
    const base = new Date(now.getFullYear(), now.getMonth(), now.getDate()); // local midnight, no string parsing
    base.setDate(base.getDate() + calOffset * 7);
    const mondayOffset = (base.getDay() + 6) % 7; // Mon=0..Sun=6
    const monday = new Date(base);
    monday.setDate(monday.getDate() - mondayOffset);

    const days = [];
    for (let i = 0; i < 7; i++) {
      const d = new Date(monday);
      d.setDate(d.getDate() + i);
      days.push(d);
    }
    return days;
  }

  // Milestones (by due_date) + meetings (by date) in [startStr, endStr] (inclusive, local
  // 'YYYY-MM-DD' strings), bucketed by day string. Shared by the month and week renderers so
  // there's one query pair to keep in sync — this used to omit m.is_cancelled from the meetings
  // SELECT even though the chip renderer read mt.is_cancelled for the ev-cancelled style, so
  // cancelled bookings never actually looked cancelled on the calendar. Fixed here, once.
  function calFetchByDay(startStr, endStr) {
    const ms = global.DB.rows(`
      SELECT m.id, m.due_date, m.name, m.status, p.id as project_id, p.title as project_title
      FROM milestones m
      JOIN projects p ON p.id = m.project_id
      WHERE m.due_date >= ? AND m.due_date <= ?`, [startStr, endStr]);

    const mtgs = global.DB.rows(`
      SELECT m.id, m.date, m.start_time, m.end_time, m.title, m.is_cancelled, m.tags, p.id as project_id, p.title as project_title
      FROM meetings m
      LEFT JOIN projects p ON p.id = m.project_id
      WHERE m.date >= ? AND m.date <= ?`, [startStr, endStr]);

    const byDay = {};
    for (const m of ms) {
      (byDay[m.due_date] = byDay[m.due_date] || []).push({
        id: m.id,
        name: m.name,
        kind: 'ms',
        status: m.status,
        project_id: m.project_id,
        project_title: m.project_title
      });
    }
    for (const mt of mtgs) {
      (byDay[mt.date] = byDay[mt.date] || []).push({
        id: mt.id,
        name: mt.title,
        kind: 'mt',
        cancelled: !!mt.is_cancelled,
        start_time: mt.start_time || '',
        end_time: mt.end_time || '',
        tags: mt.tags || '',
        project_id: mt.project_id,
        project_title: mt.project_title
      });
    }
    // Timed bookings first (earliest to latest), untimed ones after — milestones have no time
    // of their own so they sort alongside the untimed group in whatever order the query returned.
    for (const day of Object.keys(byDay)) {
      byDay[day].sort((a, b) => {
        // By the time of day, not by the text ("10:00" < "8:30" < "9:00" as text). A blank time, or a text that is not a time, goes last.
        const at = global.UI.timeOrderKey(a.start_time), bt = global.UI.timeOrderKey(b.start_time);
        return at === bt ? 0 : at < bt ? -1 : 1;
      });
    }
    return byDay;
  }

  // One event chip, shared by month cells (no styleAttr) and week event blocks (styleAttr carries
  // the absolute top/height positioning from calEventBlockLayout).
  //
  // opts.compactable marks a chip whose box can end up too narrow for its full label to read (the
  // Resource Timeline's per-instrument lanes, where a short booking's width is a few percent of a
  // day column) — see the Timeline call site. Rather than guess a width in pixels here (the actual
  // column width is a grid `1fr` unknown until layout), the chip renders all three label tiers at
  // once (.ev-label-full/-compact/-icon), and a post-render pass in app.js's renderView (after the
  // DOM is inserted, so nothing flashes) adds `lbl-compact`/`lbl-icon` to pick whichever tier
  // actually fits (`scrollWidth > clientWidth`) — a measurement, not an estimate, so it holds at
  // any column width, and never needs to widen the box itself (CSS shows the full tier again, and
  // grows the box, on :hover/:focus-visible instead).
  function calEvChipHtml(e, styleAttr, opts) {
    const compactable = !!(opts && opts.compactable);
    const icon = e.kind === 'mt' ? '📅' : '🎯';
    const cls = `ev ${e.kind === 'mt' ? 'mt' : e.status === 'done' ? 'done' : ''} ${e.cancelled ? 'ev-cancelled' : ''}`;
    const dataAttrs = `data-act="${e.kind === 'mt' ? 'edit-booking' : 'edit-milestone'}" data-id="${e.id}"`;
    const tagList = global.UI.parseTags(e.tags).join(', ');
    // Times are shown as a list shows them (09:00, never 9:00), and a stored text that is not a time as itself with its hidden characters made visible.
    const shownTime = (t) => global.UI.timeShown(t) || global.UI.visibleText(t);
    const timeTip = e.start_time ? shownTime(e.start_time) + (e.end_time ? '\u2013' + shownTime(e.end_time) : '') + ' ' : '';
    const title = `title="${esc(timeTip + e.name + (tagList ? ' [' + tagList + ']' : '') + (e.project_title ? ' (' + e.project_title + ')' : ''))}"`;
    if (!compactable) {
      return `
      <div class="${cls}" style="${styleAttr || ''}" ${dataAttrs} ${title}>
        ${icon} ${e.start_time ? `<span class="mono" style="font-size:10px">${esc(shownTime(e.start_time))}</span> ` : ''}${esc(e.name)}${tagChips(e.tags)}
      </div>`;
    }
    // Resource Timeline chips: a short booking's box (a few percent of a day column) can be too
    // narrow even for "📅 09:00", let alone the full name. Rather than widen the box (which used
    // to overlap the neighbouring booking — see the CSS `min-width` this replaces), the chip
    // carries all three label tiers at once (full / compact-time / icon-only), and a post-render
    // measuring pass in app.js's renderView adds `lbl-compact`/`lbl-icon` to pick whichever one
    // actually fits its real, unwidened box — CSS shows only one tier at a time by default, but
    // reveals the full label again (and grows the box, via :hover/:focus-visible) so it's always
    // readable without relying solely on the title tooltip's hover delay. tabindex makes that
    // keyboard-reachable too, not just mouse-hover.
    return `
      <div class="${cls}" style="${styleAttr || ''}" ${dataAttrs} ${title} tabindex="0" role="button">
        <span class="ev-label-full">${icon} ${e.start_time ? `<span class="mono" style="font-size:10px">${esc(shownTime(e.start_time))}</span> ` : ''}${esc(e.name)}${tagChips(e.tags)}</span>
        <span class="ev-label-compact">${icon} <span class="mono" style="font-size:10px">${esc(shownTime(e.start_time || ''))}</span></span>
        <span class="ev-label-icon">${icon}</span>
      </div>`;
  }

  /* ---- Hour-grid layout helpers ----
     Shared by the week view below and (per the roadmap) the resource timeline that follows it:
     turning an "HH:MM" time into a vertical pixel offset within a day column, and laying out a
     timed event's block (top + height) from its start/end. hourPx is a parameter rather than
     baked in so a denser timeline grid can reuse the same math at a different scale. */
  const CAL_HOUR_PX = 48; // px per hour row at the week view's default scale
  const CAL_DAY_HOURS = 24;
  // The Timeline lays days out horizontally at whatever width the lane column happens to be, so
  // "px per hour" doesn't apply — calTimeToPx/calEventBlockLayout's math is unit-agnostic (it's
  // just mins/60*hourPx), so passing a "% per hour" scale instead reuses the exact same helpers
  // to place a block as a percentage of the day-cell's width rather than a pixel height.
  const CAL_TL_HOUR_PCT = 100 / CAL_DAY_HOURS;

  function calTimeToPx(hhmm, hourPx) {
    const mins = global.UI.timeToMinutes(hhmm);
    return mins == null ? null : (mins / 60) * (hourPx || CAL_HOUR_PX);
  }

  // { top, height } in px for a timed event's block. A missing/unparsable/non-positive duration
  // still gets a small fixed-height block so the event stays visible and clickable.
  function calEventBlockLayout(start, end, hourPx) {
    const px = hourPx || CAL_HOUR_PX;
    const top = calTimeToPx(start, px);
    if (top == null) return null;
    const endPx = calTimeToPx(end, px);
    const MIN_H = 20;
    const height = (endPx != null && endPx > top) ? Math.max(MIN_H, endPx - top) : MIN_H;
    return { top, height };
  }

  // Hour-label gutter markup (00:00, 01:00, ... 23:00), one row per hour at hourPx tall.
  function calHourLabelsHtml(hourPx) {
    const px = hourPx || CAL_HOUR_PX;
    let out = '';
    for (let h = 0; h < CAL_DAY_HOURS; h++) {
      out += `<div class="cal-hour-row" style="height:${px}px"><span class="cal-hour-label">${String(h).padStart(2, '0')}:00</span></div>`;
    }
    return out;
  }

  // One day column's backing click-to-book layer: an hour-tall slot per hour, each pre-filling
  // that hour as the new booking's start/end. Event blocks render on top of these (both are
  // positioned, so they stack above in DOM order) and click dispatch resolves the nearest
  // ancestor with data-act, so clicking an event still opens edit-booking/edit-milestone rather
  // than falling through to the slot underneath it.
  function calHourSlotsHtml(ds, hourPx) {
    const px = hourPx || CAL_HOUR_PX;
    let out = '';
    for (let h = 0; h < CAL_DAY_HOURS; h++) {
      const startHH = String(h).padStart(2, '0') + ':00';
      // The 23:00 slot gets no end prefill: a hard-coded 23:59 would make a 59-minute booking
      // that can trip a 60-minute min-duration constraint before the user has touched anything.
      const endHH = h + 1 < 24 ? String(h + 1).padStart(2, '0') + ':00' : '';
      out += `
        <div class="cal-hour-slot clickable" role="button" tabindex="0" style="height:${px}px"
             data-act="new-booking" data-date="${ds}" data-start="${startHH}"${endHH ? ` data-end="${endHH}"` : ''}
             aria-label="Add a booking at ${startHH} on ${ds}"
             data-tooltip="Click to add a booking at ${startHH} on ${ds}"></div>`;
    }
    return out;
  }

  // Timeline's per-lane, per-day analog of calHourSlotsHtml: horizontal instead of vertical, so
  // slots are equal-width percentages rather than fixed px, and each one also carries data-inst
  // so a click prefills the lane's instrument alongside the date/time (see the new-booking
  // dispatcher case and newBooking's optional instrumentId parameter).
  function calTimelineHourSlotsHtml(ds, instId) {
    let out = '';
    for (let h = 0; h < CAL_DAY_HOURS; h++) {
      const startHH = String(h).padStart(2, '0') + ':00';
      // Same rule as calHourSlotsHtml: no 23:59 end prefill on the last slot.
      const endHH = h + 1 < 24 ? String(h + 1).padStart(2, '0') + ':00' : '';
      out += `
        <div class="cal-tl-hour-slot clickable" role="button" tabindex="0" style="width:${CAL_TL_HOUR_PCT}%"
             data-act="new-booking" data-date="${ds}" data-start="${startHH}"${endHH ? ` data-end="${endHH}"` : ''}${instId ? ` data-inst="${instId}"` : ''}
             aria-label="Add a booking at ${startHH} on ${ds}${instId ? ' for this instrument' : ''}"
             data-tooltip="Click to add a booking at ${startHH} on ${ds}${instId ? ' for this instrument' : ''}"></div>`;
    }
    return out;
  }

  function calendar() {
    if (calMode === 'week') return calendarWeek();
    if (calMode === 'timeline') return calendarTimeline();
    return calendarMonth();
  }

  function calendarMonth() {
    const base = new Date();
    const shifted = new Date(base.getFullYear(), base.getMonth() + calOffset, 1);
    const sy = shifted.getFullYear(), sm = shifted.getMonth();
    const monthLabel = shifted.toLocaleDateString(DATE_LOCALE, { month: 'long', year: 'numeric' });

    const firstDayOfMonth = new Date(sy, sm, 1);
    const lastDayOfMonth = new Date(sy, sm + 1, 0);

    // Calculate first Monday on or before the 1st
    const start = new Date(firstDayOfMonth);
    const dayOfWeek = (start.getDay() + 6) % 7;
    start.setDate(start.getDate() - dayOfWeek);

    // Calculate last Sunday on or after last day
    const end = new Date(lastDayOfMonth);
    const endDayOfWeek = (end.getDay() + 6) % 7;
    end.setDate(end.getDate() + (6 - endDayOfWeek));

    const startStr = global.UI.ymd(start);
    const endStr = global.UI.ymd(end);
    const byDay = calFetchByDay(startStr, endStr);

    const dow = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    let headerCells = dow.map((d) => `<div class="dow">${d}</div>`).join('');
    let cells = '';

    const cur = new Date(start);
    const todayStr = today();

    while (cur <= end) {
      // Use local ymd(), not toISOString().slice(0,10): `cur` is a local-midnight Date, and at a
      // UTC+ offset (e.g. Israel) toISOString() re-describes that instant in UTC, which falls on
      // the PREVIOUS day — so the event lookup key, the "new booking" prefill date, and the
      // tooltip would all be one day behind the visible day-of-month label. See UI.ymd's own
      // comment in js/ui.js and GitHub issue #14.
      const ds = global.UI.ymd(cur);
      const isToday = ds === todayStr;
      const inMonth = cur.getMonth() === sm;
      const evs = byDay[ds] || [];

      cells += `
      <div class="cal-cell clickable ${isToday ? 'today' : ''} ${!inMonth ? 'other-month' : ''}"
           data-act="new-booking" data-date="${ds}" data-tooltip="Click to add a booking on ${ds}">
        <div class="cal-cell-head">
          <span class="num">${cur.getDate()}</span>
          ${isToday ? '<span class="today-tag">Today</span>' : ''}
        </div>
        <div class="cal-events">
          ${evs.map((e) => calEvChipHtml(e)).join('')}
        </div>
      </div>`;
      cur.setDate(cur.getDate() + 1);
    }

    return `
    <div class="card">
      ${calToolbarHtml(monthLabel, 'Month')}
      <div class="cal-grid-header">${headerCells}</div>
      <div class="cal-grid">${cells}</div>
    </div>`;
  }

  // Monday..Sunday of (today + calOffset weeks), hourly grid with an all-day lane above it for
  // untimed events (milestones, and any booking saved without a start time).
  function calendarWeek() {
    const dow = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    const days = calWeekDays();

    const startStr = global.UI.ymd(days[0]);
    const endStr = global.UI.ymd(days[6]);
    const byDay = calFetchByDay(startStr, endStr);
    const todayStr = today();

    const weekLabel = `${days[0].toLocaleDateString(DATE_LOCALE, { month: 'short', day: 'numeric' })} – `
      + `${days[6].toLocaleDateString(DATE_LOCALE, { month: 'short', day: 'numeric', year: 'numeric' })}`;

    const dayInfos = days.map((d, i) => {
      const ds = global.UI.ymd(d); // local calendar day, not toISOString() — see calFetchByDay/ymd comments
      const evs = byDay[ds] || [];
      return {
        ds,
        date: d,
        dow: dow[i],
        isToday: ds === todayStr,
        allDay: evs.filter((e) => !e.start_time), // milestones + untimed bookings
        timed: evs.filter((e) => e.start_time)
      };
    });

    const headHtml = dayInfos.map((d) => `
      <div class="cal-week-daycol-head ${d.isToday ? 'today' : ''}">
        <span class="dow">${d.dow}</span><span class="num">${d.date.getDate()}</span>
        ${d.isToday ? '<span class="today-tag">Today</span>' : ''}
      </div>`).join('');

    const alldayHtml = dayInfos.map((d) => `
      <div class="cal-week-allday-col clickable" role="button" tabindex="0" data-act="new-booking" data-date="${d.ds}" aria-label="Add a booking on ${d.ds}" data-tooltip="Click to add a booking on ${d.ds}">
        ${d.allDay.map((e) => calEvChipHtml(e)).join('')}
      </div>`).join('');

    const gridHeight = CAL_HOUR_PX * CAL_DAY_HOURS;
    const bodyHtml = dayInfos.map((d) => `
      <div class="cal-week-daycol" style="height:${gridHeight}px">
        ${calHourSlotsHtml(d.ds, CAL_HOUR_PX)}
        ${d.timed.map((e) => {
          const layout = calEventBlockLayout(e.start_time, e.end_time, CAL_HOUR_PX);
          if (!layout) return '';
          return calEvChipHtml(e, `position:absolute;left:2px;right:2px;top:${layout.top}px;height:${layout.height}px`);
        }).join('')}
      </div>`).join('');

    return `
    <div class="card">
      ${calToolbarHtml(weekLabel, 'Week')}
      <div class="cal-week">
        <div class="cal-week-header">
          <div class="cal-week-gutter"></div>
          ${headHtml}
        </div>
        <div class="cal-week-allday">
          <div class="cal-week-gutter cal-week-allday-label">All day</div>
          ${alldayHtml}
        </div>
        <div class="cal-week-scroll">
          <div class="cal-week-body" style="height:${gridHeight}px">
            <div class="cal-week-gutter cal-week-hours">${calHourLabelsHtml(CAL_HOUR_PX)}</div>
            ${bodyHtml}
          </div>
        </div>
      </div>
    </div>`;
  }

  // Per-instrument resource timeline: one lane (row) per instrument, the same Monday..Sunday
  // week range as Week mode (calWeekDays, calOffset counted in weeks) across as columns. A
  // booking renders as a proportional block inside its day cell — reusing calTimeToPx at a
  // percent-per-hour scale (CAL_TL_HOUR_PCT) rather than a full 24-row hour axis, which would be
  // too dense stacked one row per instrument. Cancelled bookings still render (styled via the
  // shared .ev-cancelled class from calEvChipHtml) rather than disappearing from the lane.
  function calendarTimeline() {
    const dow = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    const days = calWeekDays();
    const startStr = global.UI.ymd(days[0]);
    const endStr = global.UI.ymd(days[6]);
    const todayStr = today();

    const weekLabel = `${days[0].toLocaleDateString(DATE_LOCALE, { month: 'short', day: 'numeric' })} – `
      + `${days[6].toLocaleDateString(DATE_LOCALE, { month: 'short', day: 'numeric', year: 'numeric' })}`;

    // Lanes: every active instrument, plus any retired instrument booked somewhere in this
    // range — history renders (labelled via UI.retiredName), it just doesn't clutter every other
    // week once nothing in view still references it.
    const instruments = global.DB.rows(`
      SELECT id, name, is_retired FROM instruments
      WHERE is_retired = 0
         OR id IN (
           SELECT DISTINCT mi.instrument_id FROM meeting_instruments mi
           JOIN meetings m ON m.id = mi.meeting_id
           WHERE m.date >= ? AND m.date <= ?
         )
      ORDER BY is_retired ASC, name ASC`, [startStr, endStr]);

    // One row per (instrument, booking) via meeting_instruments — a multi-instrument booking
    // appears in every one of its lanes, the same attribution rule reports.js documents for its
    // per-instrument aggregations. is_cancelled is selected (not filtered out) so cancelled
    // bookings still render, just styled via calEvChipHtml's ev-cancelled class.
    const bookingRows = global.DB.rows(`
      SELECT mi.instrument_id, m.id, m.date, m.start_time, m.end_time, m.title, m.is_cancelled,
             p.id as project_id, p.title as project_title
      FROM meeting_instruments mi
      JOIN meetings m ON m.id = mi.meeting_id
      LEFT JOIN projects p ON p.id = m.project_id
      WHERE m.date >= ? AND m.date <= ?`, [startStr, endStr]);

    // "instrument_id|date" -> [events], mirroring calFetchByDay's per-day bucketing.
    const byInstDay = {};
    for (const r of bookingRows) {
      const key = r.instrument_id + '|' + r.date;
      (byInstDay[key] = byInstDay[key] || []).push({
        id: r.id, name: r.title, kind: 'mt', cancelled: !!r.is_cancelled,
        start_time: r.start_time || '', end_time: r.end_time || '',
        project_id: r.project_id, project_title: r.project_title
      });
    }

    const headHtml = days.map((d, i) => {
      const ds = global.UI.ymd(d);
      return `
      <div class="cal-tl-daycol-head ${ds === todayStr ? 'today' : ''}">
        <span class="dow">${dow[i]}</span><span class="num">${d.getDate()}</span>
      </div>`;
    }).join('');

    const rowsHtml = instruments.map((inst) => {
      const label = global.UI.retiredName(inst.name, !!inst.is_retired);
      const dayCells = days.map((d) => {
        const ds = global.UI.ymd(d);
        const evs = byInstDay[inst.id + '|' + ds] || [];
        // Untimed bookings (saved without a start_time) used to ALL render the exact same
        // full-height strip (left:2px;right:2px;top:2px;bottom:2px) — a second one silently sat
        // on top of and hid the first, so a lane with more than one untimed booking on the same
        // day only ever showed one of them. Collected separately here and stacked into thin
        // horizontal slices of the cell (one per booking) instead, so every untimed booking stays
        // its own visible, clickable chip.
        const timedEvs = [], untimedEvs = [];
        evs.forEach((e) => {
          (calTimeToPx(e.start_time, CAL_TL_HOUR_PCT) == null ? untimedEvs : timedEvs).push(e);
        });
        // Sorted by start so each chip's MIN_W floor can be checked against the NEXT chip's own
        // left edge — a floor that would push past a neighbour's slot is exactly the ~3px overlap
        // two back-to-back 1-hour bookings used to show (MIN_W is a generous floor for an
        // isolated short booking with room to spare; it must never win against an actual
        // neighbour). Ties (identical leftPct) can't be reordered away, so a neighbour distance of
        // 0 simply drops the floor entirely for that chip rather than overlapping regardless.
        const sortedTimed = timedEvs.slice().sort((a, b) => (calTimeToPx(a.start_time, CAL_TL_HOUR_PCT) || 0) - (calTimeToPx(b.start_time, CAL_TL_HOUR_PCT) || 0));
        const timedHtml = sortedTimed.map((e, i) => {
          // Reuses calTimeToPx (the same time→position math the Week grid uses) at a % scale —
          // see CAL_TL_HOUR_PCT. calEventBlockLayout's own MIN_H clamp assumes px, so its 20px
          // floor isn't reused verbatim here: at a % width, a 20% minimum would make short
          // bookings look hours long, so a small % floor (MIN_W) is applied directly instead.
          const leftPct = calTimeToPx(e.start_time, CAL_TL_HOUR_PCT);
          const endPct = calTimeToPx(e.end_time, CAL_TL_HOUR_PCT);
          const MIN_W = 4;
          const natural = (endPct != null && endPct > leftPct) ? endPct - leftPct : 0;
          // How far this chip could stretch before it would overlap the NEXT one — the rest of
          // the day column (100% - leftPct) when this is the last chip of the day. Two bookings
          // starting at the exact same instant (a rare tie: normally only possible when one of
          // them is cancelled, since the clash check in js/commands-bookings.js blocks real overlaps) leave zero room —
          // there is no width that avoids overlapping there, so this floors out at (near) 0
          // rather than reintroduce the ~3px overlap MIN_W used to cause for the common case.
          const next = sortedTimed[i + 1];
          const roomPct = next ? Math.max(0, calTimeToPx(next.start_time, CAL_TL_HOUR_PCT) - leftPct) : Math.max(0, 100 - leftPct);
          const widthPct = Math.min(Math.max(MIN_W, natural), roomPct);
          return calEvChipHtml(e, `position:absolute;left:${leftPct}%;width:${widthPct}%;top:2px;bottom:2px;z-index:2`, { compactable: true });
        }).join('');
        // CAL_TL_CELL_H must match .cal-tl-daycell's CSS height (css/app.css); the 2px top/bottom
        // inset matches the single-untimed-booking case this replaces.
        const CAL_TL_CELL_H = 34;
        const availH = CAL_TL_CELL_H - 4;
        const slotH = untimedEvs.length ? availH / untimedEvs.length : availH;
        const untimedHtml = untimedEvs.map((e, i) => {
          const top = 2 + i * slotH;
          return calEvChipHtml(e, `position:absolute;left:2px;right:2px;top:${top}px;height:${Math.max(slotH - 1, 4)}px`, { compactable: true });
        }).join('');
        // Untimed chips are full-width strips (left:2px;right:2px) that would otherwise sit on top
        // of and swallow any timed chip sharing the same cell, since later DOM order paints last —
        // emit them FIRST so a timed chip (also lifted with its own z-index above) stays clickable
        // rather than being hit-tested as whichever untimed strip happens to cover it.
        const blocksHtml = untimedHtml + timedHtml;
        // A retired instrument's lane still shows its history, but an empty slot in it should not
        // pre-lock a brand-new booking to a resource that's no longer available for new work —
        // omit data-inst there so the click still opens New Booking (date/time prefilled) without
        // the instrument. mountTokenPicker's own dropdown would exclude a retired instrument from
        // a new booking anyway; this just keeps the timeline's shortcut consistent with that.
        return `
          <div class="cal-tl-daycell ${ds === todayStr ? 'today' : ''}">
            ${calTimelineHourSlotsHtml(ds, inst.is_retired ? '' : inst.id)}
            ${blocksHtml}
          </div>`;
      }).join('');
      return `
        <div class="cal-tl-row">
          <div class="cal-tl-lane-label" title="${esc(label)}">${esc(label)}</div>
          ${dayCells}
        </div>`;
    }).join('');

    return `
    <div class="card">
      ${calToolbarHtml(weekLabel, 'Week')}
      ${instruments.length === 0
        ? `<div class="faint small" style="padding:16px 4px">No instruments to show.</div>`
        : `
      <div class="cal-tl">
        <div class="cal-tl-header">
          <div class="cal-tl-lane-label cal-tl-lane-label-head">Instrument</div>
          ${headHtml}
        </div>
        <div class="cal-tl-body">
          ${rowsHtml}
        </div>
      </div>`}
    </div>`;
  }

  /* ---------------- Settings ---------------- */
  /* The Assistant Connection card (Settings). The status line is patched in place by app.js when the
     bridge's status changes (see paintAssistantStatus), so a half-typed code is never wiped. */
  // The connection and the contact-details choice are held in this browser's storage and read by the one tab that is connected (the
  // tab that may write). A tab that is read-only because the database is open elsewhere could change what the connected tab does while
  // its own card shows something else, so it cannot change them: the controls are disabled and say why.
  const READ_ONLY_HINT = 'This tab is read-only because the database is open in another tab. Change the assistant settings in the other tab.';
  const CONNECTION_WHAT = 'change the assistant connection settings';
  function tabGate() { return global.DB.isReadOnly ? ` disabled data-read-only-gate title="${esc(READ_ONLY_HINT)}"` : ''; }
  function assistantCard() {
    const B = global.Bridge;
    if (!B) return '';
    const on = B.enabled();
    const status = B.status();
    const contacts = B.contactsAllowed();
    const adminReq = B.adminRequestsAllowed();
    const changes = global.DB.rows("SELECT at, summary FROM change_log WHERE actor = 'ai' ORDER BY id DESC LIMIT 10");
    const when = (at) => { const d = new Date(at); return isNaN(d.getTime()) ? String(at) : d.toLocaleString(); };
    return `
    <div class="card mb-16" id="assistant-card">
      <div class="card-title">${ic('sparkles')} Assistant Connection</div>
      <div class="card-body">
        <div class="faint small mb-8">Lets an AI assistant in Claude Desktop look up and change your facility records, through a small helper program running on this computer. Every change the assistant asks for must be allowed here first. Unless you turn on \u201CLet the Assistant Request Admin Changes\u201D below, it works like a person without Admin Mode: it can make and change bookings and work inside existing projects, but not change people, instruments, grants, service entries, new projects or settings.</div>
        ${global.DB.isReadOnly ? `<div class="admin-hint" id="assistant-read-only" data-read-only-note>${esc(READ_ONLY_HINT)}</div>` : ''}
        ${adminNote('Turning the connection on, saving its settings and making, showing or copying the pairing code need Admin Mode. Turning the connection off never does.', 'assistant-connection-note')}
        <div class="row mb-8">
          <div class="grow"><div style="font-weight:600">Assistant Connection (this browser only)</div></div>
          <label class="row" style="cursor:pointer;gap:8px">
            ${on
    ? `<input type="checkbox" id="assistant-on" checked data-act="assistant-off"${tabGate()} />`
    : `<input type="checkbox" id="assistant-on" data-act="assistant-on"${tabGate() || gateField('turn on the assistant connection')} />`}
            <span class="small font-medium">${on ? 'On' : 'Off'}</span>
          </label>
        </div>
        <div class="grid cols-2">
          <div class="field">
            <label for="assistant-port">Helper Port</label>
            <input class="input" id="assistant-port" type="number" min="1" max="65535" step="1" value="${esc(B.port())}"${gateField(CONNECTION_WHAT)} />
          </div>
          <div class="field">
            <label for="assistant-code">Pairing Code</label>
            <div class="row">
              <input class="input grow" id="assistant-code" type="password" autocomplete="off" spellcheck="false" value="${esc(B.code())}" placeholder="At least 20 characters"${gateField(CONNECTION_WHAT)} />
              <button class="btn btn-secondary btn-sm" type="button" id="assistant-code-toggle" data-act="assistant-code-toggle" aria-controls="assistant-code" aria-pressed="false"${gate('show the pairing code')}>${ic('eye')} Show</button>
            </div>
            <div class="row mt-8" style="gap:8px;flex-wrap:wrap">
              <button class="btn btn-secondary btn-sm" type="button" id="assistant-code-generate" data-act="assistant-code-generate"${gate('make a new pairing code')}>${ic('sparkles')} Generate Code</button>
              <button class="btn btn-secondary btn-sm" type="button" id="assistant-code-copy" data-act="assistant-code-copy"${gate('copy the pairing code')}>${ic('copy')} Copy</button>
            </div>
            <div class="faint small mt-8">The same code must be in the extension's settings in Claude Desktop. Generate one here, copy it, paste it there, then save.</div>
          </div>
        </div>
        <button class="btn btn-primary btn-sm mt-8" data-act="assistant-save"${tabGate() || gate(CONNECTION_WHAT)}>${ic('check')} Save Connection Settings</button>
        <div class="assistant-status mt-12" id="assistant-status" data-status="${esc(status)}" role="status">
          <span class="ast-dot" aria-hidden="true"></span>
          <span class="assistant-status-text">${esc(B.describe(status))}</span>
        </div>
        <div class="divider"></div>
        <div class="row mb-8">
          <div class="grow"><div style="font-weight:600">Let the Assistant See Contact Details</div></div>
          <label class="row" style="cursor:pointer;gap:8px">
            ${contacts
    ? `<input type="checkbox" id="assistant-contacts" checked data-act="assistant-contacts-off"${tabGate()} />`
    : `<input type="checkbox" id="assistant-contacts" data-act="assistant-contacts-on"${tabGate() || gateField('let the assistant see contact details')} />`}
            <span class="small font-medium">${contacts ? 'On' : 'Off'}</span>
          </label>
        </div>
        <div class="faint small" id="assistant-contacts-note">${contacts
    ? 'On: the assistant can read and search every person\u2019s email, mobile number, Work ID, ORCID iD and Other ID. Whatever the assistant sees goes to the company that runs it. Turn this off to hide them again.'
    : 'Off: the assistant sees \u201C[hidden]\u201D in place of every person\u2019s email, mobile number, Work ID, ORCID iD and Other ID, and cannot search by them. Whatever the assistant does see goes to the company that runs it. Turning this on needs Admin Mode.'}</div>
        <div class="divider"></div>
        <div class="row mb-8">
          <div class="grow"><div style="font-weight:600">Let the Assistant Request Admin Changes</div></div>
          <label class="row" style="cursor:pointer;gap:8px">
            ${adminReq
    ? `<input type="checkbox" id="assistant-admin" checked data-act="assistant-admin-off"${tabGate()} />`
    : `<input type="checkbox" id="assistant-admin" data-act="assistant-admin-on"${tabGate() || gateField('let the assistant request admin changes')} />`}
            <span class="small font-medium">${adminReq ? 'On' : 'Off'}</span>
          </label>
        </div>
        <div class="faint small" id="assistant-admin-note">${adminReq
    ? 'On: while Admin Mode is on, the assistant can ask for changes that need Admin Mode: people, instruments, training records, grants, service entries, new projects and billing decisions. Every one still waits for your Allow in a dialog, and Settings, backups and clearing data stay closed to it.' + (adminOn() ? '' : ' Admin Mode is off right now, so the assistant cannot ask for them.') + ' Turn this off to stop it.'
    : 'Off: the assistant cannot ask for anything that needs Admin Mode, whatever Admin Mode is set to here. Turning this on needs Admin Mode, and each change the assistant then asks for still needs your Allow.'}</div>
        <div class="divider"></div>
        <div style="font-weight:600" class="mb-8">Recent Assistant Changes</div>
        ${changes.length ? `
        <div class="ar-list" id="assistant-changes">
          ${changes.map((c) => `<div class="ar-row"><div class="ar-k">${esc(when(c.at))}</div><div class="ar-v">${esc(c.summary || '\u2014')}</div></div>`).join('')}
        </div>` : '<div class="faint small" id="assistant-changes">Nothing yet. Changes the assistant makes, after you allow them, are listed here.</div>'}
      </div>
    </div>`;
  }

  /* The Device Sync card (Settings). Drawn only where device sync can run: a cloud storage is built in
     (Sync.status().available), this is not the demo sandbox and not a browser without storage. Every
     string it shows that came from the sync engine (the account, a device name, a message) is
     untrusted: it is escaped, and a device name has its hidden characters made visible. Setting up,
     joining, changing the passphrase, resetting the cloud copy and settling a difference need Admin
     Mode (app.js ADMIN_ACTS); Sync Now, Reconnect, Reload and turning sync off never do. A tab that is
     read-only (the database is open in another tab) does not sync at all: the card says so and
     offers nothing. */
  const SYNC_READ_ONLY_HINT = 'This tab is read-only because the database is open in another tab. Device sync runs in that tab.';
  function syncTabGate() { return global.DB.isReadOnly ? ` disabled data-read-only-gate title="${esc(SYNC_READ_ONLY_HINT)}"` : ''; }
  // Whether device sync could run in this browser at all (a cloud storage is built in, not the demo
  // sandbox, not the in-memory session). A read-only tab does not start the engine, so its status
  // says "not available"; this is how it knows to draw the card that says why nothing can be done here.
  function syncOffered() {
    const S = global.Sync;
    if (!S || global.IS_DEMO || typeof S.adapters !== 'function' || !S.adapters().length) return false;
    try { return global.DB.isMemoryOnly() !== true; } catch (_) { return false; }
  }
  const syncWhen = (at) => { const d = new Date(at); return at && !isNaN(d.getTime()) ? d.toLocaleString() : ''; };
  const syncName = (name) => esc(global.UI.visibleText(name || ''));
  // The cloud storage a device uses, in words: the provider's own label where it is known ("Google Drive"), else "the cloud storage".
  // The one rule for every sentence about signing in again: the same name in the status line, the indicator's tooltip, the toast and the
  // connection's own message. (Other sentences, written for any provider, say "the cloud storage".)
  function syncStorageName(s) {
    try {
      const S = global.Sync;
      const a = S && typeof S.adapters === 'function' && s ? S.adapters().find((x) => x.id === s.adapterId) : null;
      // A connection that a sentence names in words of its own ("the sync folder") gives them; otherwise its label.
      if (a && typeof a.noun === 'string' && a.noun.trim()) return a.noun;
      if (a && typeof a.label === 'string' && a.label.trim()) return a.label;
    } catch (_) { /* no label: the general words */ }
    return 'the cloud storage';
  }
  // Whether a status is about the folder connection (js/sync-folder.js): a folder the person picked on this device, which their
  // own sync program keeps in step. Its sentences speak of the folder and of permission, never of an account or signing in.
  const syncIsFolder = (s) => !!s && s.adapterId === 'folder';
  const SYNC_FOLDER_PERMISSION = 'The app needs your permission to use the sync folder again. Click Reconnect and allow it; nothing is lost meanwhile.';
  // One sentence per state, for the card's status line. Plain text; escaped where it is drawn.
  function syncStateText(s) {
    const msg = s.error && s.error.message ? s.error.message : '';
    switch (s.state) {
      case 'synced':
        // A folder that another program fills: a question waits until the folder has stayed the same (js/sync.js).
        if (s.waiting === 'arriving') return 'Waiting for the sync folder to settle: files from another device may still be arriving. Sync looks again by itself and asks you anything only once the folder has stayed the same for 10 minutes.';
        return 'Up to date.';
      case 'syncing': return 'Syncing…';
      case 'offline':
        if (syncIsFolder(s)) return msg || 'The sync folder cannot be reached right now. Changes stay on this device and are sent when the folder is back.';
        return 'Offline. Changes stay on this device and are sent when the connection returns.';
      // Signed in to another account than the one this device syncs through: the engine's own sentence names the right one.
      case 'needs-sign-in':
        if (s.error && s.error.code === 'wrong-account' && msg) return msg;
        // The folder: the browser asks again for permission (after it was closed, most browsers do), or the folder must be chosen.
        if (syncIsFolder(s)) return msg || SYNC_FOLDER_PERMISSION;
        return 'Signed out of ' + syncStorageName(s) + '. Reconnect to keep syncing; nothing is lost meanwhile.';
      case 'update-ready': return 'Changes from another device are ready. They are applied as soon as what you are doing now is finished.';
      case 'conflict': return 'This device and another device both changed the data. Choose which data to keep.';
      case 'needs-app-update': {
        const who = s.error && s.error.deviceName ? global.UI.visibleText(s.error.deviceName) : 'Another device';
        const app = s.error && s.error.app ? ` (version ${global.UI.visibleText(s.error.app)})` : '';
        return `${who} uses a newer version of the app${app}. Reload to update this one and keep syncing.`;
      }
      case 'needs-rejoin': return msg || 'This device must join the synced copy again.';
      case 'error':
        if (s.error && s.error.code === 'cannot-save') return 'This device cannot save its changes right now, so nothing is sent or received. Sync tries again by itself.';
        // The tail is left out when the sentence already says when it is tried again (many of the cloud storage's own do).
        if (/\bat the next check\.?$/.test(msg)) return 'Sync stopped: ' + msg;
        return 'Sync stopped: ' + (msg || 'something went wrong.') + ' It is tried again at the next check.';
      default: return '';
    }
  }
  /* syncRoundTimeLeft: the engine's estimate of the seconds a transfer still needs, rounded the way the screen says it.

     WHAT GOES IN: a number of seconds (Sync.status().progress.secondsLeft), or null when the engine has no estimate.
     WHAT COMES OUT: one of
       null                          say nothing about time (no estimate, or a number that is not a real, non-negative one)
       { few: true }                 under 10 seconds: "a few seconds"
       { seconds: n }                under a minute: n is a multiple of 10 (10, 20 ... 50)
       { minutes: n }                under an hour: n whole minutes (1 ... 59)
       { hours: h, minutes: m }      an hour or more: m is a multiple of 5 (0, 5 ... 55)
     STEP BY STEP
       1. Under 10 seconds the exact number would change every moment and mean nothing: "a few seconds".
       2. Under a minute, round to the nearest 10 seconds: 34 seconds is "30 seconds", 36 is "40". A value that rounds
          to 60 (55 to 59 seconds) is "1 minute".
       3. Under an hour, round to the nearest whole minute: 2 minutes 29 seconds is "2 minutes", 2 minutes 31 is "3".
          A value that rounds to 60 minutes is "1 hour".
       4. An hour or more, round to the nearest 5 minutes, then split into hours and minutes: 1 hour 7 minutes is
          "1 hour and 5 minutes", 1 hour 58 minutes is "2 hours".
     WHY ROUND AT ALL: the estimate is redrawn up to four times a second and is never exact. Shown to the second it would
     flicker ("2 minutes 13 seconds", "2 minutes 17 seconds"); rounded more coarsely the longer the wait, the words stay put
     long enough to be read and change only when the change means something.
     It is a pure function: the same number in always gives the same answer out. */
  function syncRoundTimeLeft(seconds) {
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return null;
    if (seconds < 10) return { few: true };
    if (seconds < 60) {
      const tens = Math.round(seconds / 10) * 10;
      return tens < 60 ? { seconds: tens } : { minutes: 1 };
    }
    if (seconds < 3600) {
      const m = Math.round(seconds / 60);
      return m < 60 ? { minutes: m } : { hours: 1, minutes: 0 };
    }
    const fives = Math.round(seconds / 300) * 5;
    return { hours: Math.floor(fives / 60), minutes: fives % 60 };
  }
  // The rounded time left in a sentence's words ("About 2 minutes left"), or '' when there is nothing to say.
  function syncTimeLeftWords(seconds) {
    const r = syncRoundTimeLeft(seconds);
    if (!r) return '';
    if (r.few) return 'A few seconds left';
    if (r.seconds) return `About ${r.seconds} seconds left`;
    if (r.hours === undefined) return r.minutes === 1 ? 'About 1 minute left' : `About ${r.minutes} minutes left`;
    const h = r.hours === 1 ? '1 hour' : `${r.hours} hours`;
    return `About ${h}${r.minutes ? ` and ${r.minutes} minutes` : ''} left`;
  }
  // The same as a short Title Case label for the top-bar indicator ("About 2 min Left"), or ''.
  function syncTimeLeftLabel(seconds) {
    const r = syncRoundTimeLeft(seconds);
    if (!r) return '';
    if (r.few) return 'A Few Seconds Left';
    if (r.seconds) return `About ${r.seconds} sec Left`;
    if (r.hours === undefined) return `About ${r.minutes} min Left`;
    return `About ${r.hours} h${r.minutes ? ` ${r.minutes} min` : ''} Left`;
  }
  // Bytes as "41 of 310 MB" (or "120 of 800 KB" when the whole transfer is under 1 MB). 1 MB is 1,000,000 bytes, as a
  // cloud storage counts them. Under 10 MB one decimal is shown ("0.4 of 2.5 MB"). The part done never reads above the total.
  function syncSizes(done, total) {
    const n = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
    const t = n(total); const d = Math.min(n(done), t);
    if (t < 1e6) {
      const tk = Math.max(1, Math.round(t / 1e3));
      return `${Math.min(tk, Math.round(d / 1e3))} of ${tk} KB`;
    }
    const digits = t < 1e7 ? 1 : 0;
    const f = (v) => (v / 1e6).toFixed(digits);
    return `${f(d)} of ${f(t)} MB`;
  }
  // The number of the file being moved now ("3" of 12): the one after those done, or the last when all are done.
  const syncFileNo = (p) => Math.max(1, p.filesDone < p.filesTotal ? p.filesDone + 1 : p.filesTotal);
  // A transfer's progress (Sync.status().progress) as the indicator's label: "Sending 3 of 12 · About 2 min Left".
  function syncProgressLabel(p) {
    if (!p || !(p.filesTotal > 0)) return '';
    const left = syncTimeLeftLabel(p.secondsLeft);
    return `${p.direction === 'sending' ? 'Sending' : 'Receiving'} ${syncFileNo(p)} of ${p.filesTotal}${left ? ' · ' + left : ''}`;
  }
  // The same as the card's sentence: "Receiving from the cloud storage: 3 of 12 files (41 of 310 MB). About 2 minutes left."
  function syncProgressText(p) {
    if (!p || !(p.filesTotal > 0)) return '';
    const what = p.direction === 'sending' ? 'Sending to the cloud storage' : 'Receiving from the cloud storage';
    const size = p.bytesTotal > 0 ? syncSizes(p.bytesDone, p.bytesTotal) : '';
    let head;
    if (p.filesTotal > 1) head = `${what}: ${syncFileNo(p)} of ${p.filesTotal} files${size ? ` (${size})` : ''}.`;
    else head = size ? `${what}: ${size}.` : `${what}.`;
    const left = syncTimeLeftWords(p.secondsLeft);
    return `${head} ${left ? left + '.' : 'Working out how long this will take…'}`;
  }
  /* The attached files that could not be sent or received yet (Sync.status().files), as one note under the status line, or ''. Not an
     error and not a state: everything else syncs. A file is named by the name it has in its project (looked up by its storage key; the
     person's own data, escaped, with hidden characters made visible), at most three, then "and N more". The reason is the cloud
     storage's own sentence for the first of them. */
  function syncFilesNote(s) {
    const list = Array.isArray(s.files) ? s.files : [];
    const lines = [];
    for (const direction of ['sending', 'receiving']) {
      const these = list.filter((f) => f && f.direction === direction);
      if (!these.length) continue;
      const named = these.slice(0, 3).map((f) => {
        let name = '';
        try { const r = global.DB.row('SELECT name FROM files WHERE path = ? LIMIT 1', [String(f.key)]); name = r && r.name ? String(r.name) : ''; } catch (_) { name = ''; }
        return '\u201C' + global.UI.visibleText(name || String(f.key)) + '\u201D';
      });
      const more = these.length > 3 ? ` and ${these.length - 3} more` : '';
      const n = these.length;
      const what = `${n} attached ${n === 1 ? 'file' : 'files'} could not be ${direction === 'sending' ? 'sent' : 'received'} yet (${named.join(', ')}${more}).`;
      let reason = String(these[0].message || '').trim();
      if (reason && !/[.!?]$/.test(reason)) reason += '.';
      const rest = s.state === 'synced' ? ' Everything else is synced.' : '';
      lines.push(`<div class="faint small sync-files" data-sync-files="${direction}">${esc(what + (reason ? ' ' + reason : '') + rest + ' The app tries again later by itself.')}</div>`);
    }
    return lines.join('');
  }
  // The card's status area: the status line, and while files move a progress bar under it. app.js draws it again on its
  // own as progress moves (repaintSyncCard), so it holds nothing a person can focus or type in.
  function syncStatusArea(s) {
    const p = s.progress && s.progress.filesTotal > 0 ? s.progress : null;
    const text = p ? syncProgressText(p) : syncStateText(s);
    const sending = !!p && p.direction === 'sending';
    const bar = p ? `
          <progress class="sync-progress" id="sync-progress" max="${esc(String(p.bytesTotal > 0 ? p.bytesTotal : p.filesTotal))}" value="${esc(String(p.bytesTotal > 0 ? p.bytesDone : p.filesDone))}" aria-label="${sending ? 'Sending to the Cloud Storage' : 'Receiving from the Cloud Storage'}"></progress>` : '';
    return `
          <div class="assistant-status sync-status mb-8" id="sync-state" data-status="${esc(s.state)}"${p ? ` data-progress="${sending ? 'sending' : 'receiving'}" aria-busy="true"` : ''} role="status">
            <span class="ast-dot" aria-hidden="true"></span>
            <span class="sync-state-text">${esc(text)}</span>
          </div>${bar}${syncFilesNote(s)}`;
  }
  /* Google Drive (js/sync-gdrive.js) signs in with a Google Client ID: a public name for this app that Google ties to the web
     address it is opened from. Whoever looks after that address registers one in Google Cloud Console and saves it here. It is
     facility configuration, not a secret, and saving it needs Admin Mode. */
  const GOOGLE_CLIENT_ID_KEY = 'sync-gdrive-client-id';
  const GOOGLE_CLIENT_ID_SUFFIX = '.apps.googleusercontent.com';
  /* googleClientIdProblem: whether a text can be a Google Client ID. The ONE rule: the card's Save refuses with it, and the Google
     Drive connection (js/sync-gdrive.js) treats a stored value that fails it as no client ID at all.
     WHAT GOES IN: the text as typed (or as stored). WHAT COMES OUT: null when it will do, or the sentence that says why not.
     A Google Client ID of a web app looks like "123456789012-abc123def456.apps.googleusercontent.com". Only its shape is checked,
     loosely (Google checks the rest when someone signs in): not empty; no spaces; at most 200 characters; it ends with
     ".apps.googleusercontent.com"; and what comes before that is letters, digits, "-" and "_" only (so nothing else can travel
     to Google's sign-in page inside it). Spaces at either end, as a copy and paste brings them, are not counted. */
  function googleClientIdProblem(text) {
    const v = typeof text === 'string' ? text.trim() : '';
    if (!v) return 'Type the Google Client ID.';
    if (/\s/.test(v)) return 'A Google Client ID has no spaces in it.';
    if (v.length > 200) return 'That is too long to be a Google Client ID.';
    if (!v.endsWith(GOOGLE_CLIENT_ID_SUFFIX) || v.length === GOOGLE_CLIENT_ID_SUFFIX.length) return 'A Google Client ID ends with .apps.googleusercontent.com — copy the whole of it from Google Cloud Console.';
    if (!/^[A-Za-z0-9_-]+$/.test(v.slice(0, -GOOGLE_CLIENT_ID_SUFFIX.length))) return 'A Google Client ID is made of letters, digits and dashes before .apps.googleusercontent.com.';
    return null;
  }
  // The client ID saved on this browser, when it passes the rule; '' otherwise. (js/sync-gdrive.js also has a built-in default,
  // DEFAULT_CLIENT_ID, empty for now; when it is given a value this must count it too. test/unit/sync-gdrive.test.js holds the two together.)
  function googleClientIdSaved() {
    const v = global.UI.storage.getItem(GOOGLE_CLIENT_ID_KEY);
    return typeof v === 'string' && !googleClientIdProblem(v) ? v.trim() : '';
  }
  // Why Set Up (or Join Again) cannot start with Google Drive yet (Admin Mode aside), or ''.
  function googleSetupBlocked() {
    if (global.location && global.location.protocol === 'file:') return 'Google sign-in needs the app opened from its web address, not from a file on this computer.';
    if (!googleClientIdSaved()) return 'Save a Google Client ID above first.';
    return '';
  }
  /* Which connection the card is about. On a device that syncs: the one it syncs through. On a device that does not sync yet: the
     one the person chose on the card (UI.storage "sync-connection", per browser, not synced), and until they choose, the first one
     offered that this browser can use. The app offers the folder first (it is registered first: index.html loads js/sync-folder.js
     before js/sync-gdrive.js), so the folder is the default for everyone; Google Drive directly is the second choice. */
  const SYNC_CONNECTION_KEY = 'sync-connection';
  function syncConnections() {
    const S = global.Sync;
    try { return S && typeof S.adapters === 'function' ? S.adapters() : []; } catch (_) { return []; }
  }
  function syncChosenConnection(s) {
    if (s && s.enabled) return s.adapterId;
    const offered = syncConnections();
    const usable = offered.filter((a) => !a.unavailable);
    const stored = global.UI.storage.getItem(SYNC_CONNECTION_KEY);
    if (usable.some((a) => a.id === stored)) return stored;
    if (usable.length) return usable[0].id;
    return offered.length ? offered[0].id : (s ? s.adapterId : null);
  }
  // Whether the Google Client ID box is drawn: while Google Drive sync is not set up (and Google Drive directly is the connection
  // chosen), and in any other state whenever no valid one is saved on this browser (a device that is set up but lost its saved ID
  // must be able to type it again, or it can never sign in).
  const googleClientIdWanted = (s) => !!s && syncChosenConnection(s) === 'gdrive' && (!s.enabled || !googleClientIdSaved());
  // The attributes that hold Set Up back for a reason that is not Admin Mode: Google Drive directly with no Google Client ID saved
  // (or opened from a file), or a connection this browser cannot use. Kept apart from the Admin Mode gate (data-admin-gate): with
  // Admin Mode on, nothing is disabled for Admin Mode's sake.
  function syncSetupBlock(s) {
    if (!s) return '';
    const id = syncChosenConnection(s);
    const chosen = syncConnections().find((a) => a.id === id);
    const why = chosen && chosen.unavailable ? chosen.unavailable : id === 'gdrive' ? googleSetupBlocked() : '';
    return why ? ` disabled data-sync-setup-blocked title="${esc(why)}"` : '';
  }
  /* The choice of connection, drawn while this device does not sync and more than one is offered: Use a Folder (first,
     recommended) and Use Google Drive Directly. A radio button per connection; choosing only changes what the card shows (and what
     Set Up Device Sync will use), so it needs no Admin Mode. A connection this browser cannot use is drawn disabled with the reason.
     On Android, a line of help for the folder window. */
  const SYNC_CHOICE_WORDS = {
    folder: {
      label: 'Use a Folder',
      help: 'Recommended. No registration and no account in this app: pick a folder inside your Google Drive folder, or another folder that your file-sync program keeps in step, and pick that same folder on each device.',
    },
    gdrive: {
      label: 'Use Google Drive Directly',
      help: 'For advanced use: needs your own Google Client ID, and its use counts against your own Google project.',
    },
  };
  const SYNC_ANDROID_FOLDER_HELP = 'On an Android tablet: in the folder window, open the side menu and look for Google Drive. If Google Drive cannot be picked there, pick a folder on the tablet that a sync app keeps in step with Google Drive.';
  function syncChoiceBlock(s) {
    const offered = syncConnections();
    if (offered.length < 2) return '';
    const chosen = syncChosenConnection(s);
    const android = !!(global.navigator && /Android/i.test(global.navigator.userAgent || ''));
    const rows = offered.map((a) => {
      const words = SYNC_CHOICE_WORDS[a.id] || { label: 'Use ' + a.label, help: '' };
      const off = a.unavailable ? ` disabled title="${esc(a.unavailable)}"` : '';
      const extra = (a.unavailable ? `<div class="admin-hint mb-0 mt-8" id="sync-choice-${esc(a.id)}-unavailable">${esc(a.unavailable)}</div>` : '')
        + (a.id === 'folder' && android && !a.unavailable ? `<div class="faint small mt-8" id="sync-choice-folder-android">${esc(SYNC_ANDROID_FOLDER_HELP)}</div>` : '');
      return `
          <div class="sync-choice mb-8" data-sync-choice="${esc(a.id)}">
            <label class="row" style="gap:8px;align-items:center"><input type="radio" name="sync-connection" value="${esc(a.id)}" data-act="sync-choose"${a.id === chosen ? ' checked' : ''}${off}${syncTabGate()} /> <strong>${esc(words.label)}</strong></label>
            ${words.help ? `<div class="faint small" id="sync-choice-${esc(a.id)}-help">${esc(words.help)}</div>` : ''}${extra}
          </div>`;
    }).join('');
    return `
        <div class="mb-8" id="sync-choices" role="radiogroup" aria-label="How This Device Syncs">${rows}
        </div>`;
  }
  // The client ID field, its Save and where the ID comes from: drawn while Google Drive sync is not set up, or while no ID is saved.
  function googleClientIdField() {
    const stored = global.UI.storage.getItem(GOOGLE_CLIENT_ID_KEY);
    const what = 'change the Google Client ID';
    return `
        <div class="field mb-8" id="sync-gdrive-client">
          <label for="sync-gdrive-client-id">Google Client ID</label>
          <div class="row" style="gap:8px;align-items:center">
            <input class="input grow" id="sync-gdrive-client-id" type="text" maxlength="200" autocomplete="off" spellcheck="false" placeholder="e.g. 123456789012-abc123.apps.googleusercontent.com" value="${esc(typeof stored === 'string' ? stored : '')}"${syncTabGate() || gateField(what)} />
            <button class="btn btn-secondary btn-sm" data-act="sync-gdrive-client-save"${syncTabGate() || gate(what)}>${ic('check')} Save</button>
          </div>
          <div class="faint small mt-8" id="sync-gdrive-client-help">Google asks which app is signing in. Whoever looks after this app’s web address registers it once in Google Cloud Console and copies its Google Client ID here: see <a href="docs/manual/device-sync.html" target="_blank" rel="noopener">Device Sync in the manual</a>.</div>
        </div>`;
  }

  function deviceSyncCard() {
    const S = global.Sync;
    if (!S || global.IS_DEMO) return '';
    const s = S.status();
    const readOnly = !!global.DB.isReadOnly;
    if (!s.available && !(readOnly && syncOffered())) return '';
    const head = `<div class="card-title">${ic('layers')} Device Sync</div>`;
    const google = syncChosenConnection(s) === 'gdrive';
    const folder = syncChosenConnection(s) === 'folder';
    const intro = google
      ? '<div class="faint small mb-8" id="sync-intro">Keeps this facility’s data the same on your devices (a PC and a tablet, say) through your own Google Drive. Setting up, joining and reconnecting open Google’s sign-in page, loaded from Google. On a device where Device Sync is set up, that page is also loaded in the background each time the app is opened in a new tab, so that Reconnect opens at once. The data is kept in a hidden folder of your Google Drive that only this app uses, scrambled with a passphrase only you know: Google stores it but cannot read it. Each device keeps its own copy and works without a connection. Admin Mode, the theme and the assistant connection stay separate on each device.</div>'
      : folder
        ? '<div class="faint small mb-8" id="sync-intro">Keeps this facility’s data the same on your devices (a PC and a tablet, say) through a folder you choose on each device: the app writes its files there, and your own file-sync program (Google Drive for desktop, a sync app on a tablet, OneDrive, Dropbox) carries them between the devices. The app itself contacts no one. What is in the folder is scrambled with a passphrase only you know, and each device keeps its own copy and works without a connection. Admin Mode, the theme and the assistant connection stay separate on each device.</div>'
        : '<div class="faint small mb-8" id="sync-intro">Keeps this facility’s data the same on your devices (a PC and a tablet, say) through your own cloud storage. What is stored there is scrambled with a passphrase only you know, and each device keeps its own copy and works without a connection. Admin Mode, the theme and the assistant connection stay separate on each device.</div>';
    if (!s.available) {
      return `
    <div class="card mb-16" id="device-sync-card">
      ${head}
      <div class="card-body">
        ${intro}
        <div class="admin-hint" id="sync-read-only" data-read-only-note>${esc(SYNC_READ_ONLY_HINT)}</div>
        <button class="btn btn-secondary btn-sm" data-act="sync-now"${syncTabGate()}>${ic('clock')} Sync Now</button>
      </div>
    </div>`;
    }
    const note = adminNote('Setting up, joining, changing the passphrase, resetting the cloud copy and choosing which data to keep need Admin Mode. Sync Now, Reconnect and turning sync off never do.', 'sync-admin-note');
    if (!s.enabled) {
      return `
    <div class="card mb-16" id="device-sync-card" data-sync-state="off">
      ${head}
      <div class="card-body">
        ${intro}
        ${note}
        ${syncChoiceBlock(s)}
        ${googleClientIdWanted(s) ? googleClientIdField() : ''}
        <button class="btn btn-primary btn-sm" data-act="sync-setup"${syncTabGate() || gate('set up or join device sync') || syncSetupBlock(s)}>${ic('layers')} Set Up Device Sync</button>
      </div>
    </div>`;
    }
    const adapter = S.adapters().find((a) => a.id === s.adapterId);
    // The folder connection names the folder (its name, as the folder window showed it) where another names the account.
    const rows = syncIsFolder(s) ? [
      ['Connection', esc(adapter ? adapter.label : s.adapterId || '')],
      ['Folder', s.account ? esc(s.account) : '<span class="faint">Not connected yet</span>'],
    ] : [
      ['Cloud Storage', esc(adapter ? adapter.label : s.adapterId || '')],
      ['Account', s.account ? esc(s.account) : '<span class="faint">Not signed in yet</span>'],
    ];
    rows.push(
      ['This Device', syncName(s.deviceName)],
      ['Last Synced', syncWhen(s.lastSyncedAt) ? esc(syncWhen(s.lastSyncedAt)) : '<span class="faint">Not yet</span>'],
    );
    // The folder: when a change made on another device last arrived. A folder that nothing carries any more (a copy of the sync
    // folder chosen by mistake, a sync program that stopped) still says "Up to date" on each device; this line is how a person
    // notices that nothing has come from the other devices for a long time.
    if (syncIsFolder(s)) rows.push(['Last Change Received', syncWhen(s.lastReceivedAt) ? esc(syncWhen(s.lastReceivedAt)) : '<span class="faint">Not yet</span>']);
    // The one action that answers the state the card is in.
    let stateAct = '';
    if (s.state === 'needs-sign-in') stateAct = `<button class="btn btn-primary btn-sm" data-act="sync-reconnect"${syncTabGate()}>${ic('external')} Reconnect</button>`;
    // The folder cannot be found: if it moved for good, Reconnect is how the person chooses it in its new place (the folder window
    // opens only because the remembered folder cannot be found; a folder chosen there is checked before it is used).
    else if (s.state === 'offline' && syncIsFolder(s)) stateAct = `<button class="btn btn-secondary btn-sm" data-act="sync-reconnect"${syncTabGate()}>${ic('external')} Reconnect</button>`;
    else if (s.state === 'conflict') stateAct = `<button class="btn btn-primary btn-sm" data-act="sync-resolve"${syncTabGate() || gate('choose which synced data to keep')}>${ic('alert')} Resolve</button>`;
    else if (s.state === 'needs-app-update') stateAct = `<button class="btn btn-primary btn-sm" data-act="sync-reload">${ic('compass')} Reload</button>`;
    else if (s.state === 'needs-rejoin') {
      // The cloud storage holds no synced copy for a device that was syncing: most likely the sign-in is to another account. Set Up is
      // NOT offered here (it would start a second history the other devices never see): Reconnect (to choose the account) comes first,
      // then Join Again; starting the copy again from this device is Reset Cloud Copy, below, which asks first.
      const noCopy = !!(s.error && s.error.code === 'no-vault');
      stateAct = (noCopy ? `<button class="btn btn-primary btn-sm" data-act="sync-reconnect"${syncTabGate()}>${ic('external')} Reconnect</button>` : '')
        + `<button class="btn ${noCopy ? 'btn-secondary' : 'btn-primary'} btn-sm" data-act="sync-setup"${syncTabGate() || gate('set up or join device sync') || syncSetupBlock(s)}>${ic('layers')} Join Again</button>`;
    }
    return `
    <div class="card mb-16" id="device-sync-card" data-sync-state="${esc(s.state)}">
      ${head}
      <div class="card-body">
        ${intro}
        ${note}
        ${googleClientIdWanted(s) ? googleClientIdField() : ''}
        <div class="ar-list mb-8" id="sync-details">
          ${rows.map(([k, v]) => `<div class="ar-row"><div class="ar-k">${k}</div><div class="ar-v">${v}</div></div>`).join('')}
        </div>
        <div id="sync-status-area">${syncStatusArea(s)}
        </div>
        <div class="row mt-8" style="gap:8px;flex-wrap:wrap">
          ${stateAct}
          <button class="btn btn-secondary btn-sm" data-act="sync-now"${syncTabGate()}>${ic('clock')} Sync Now</button>
          <button class="btn btn-secondary btn-sm" data-act="sync-change-passphrase"${syncTabGate() || gate('change the sync passphrase')}>${ic('edit')} Change Passphrase</button>
          <button class="btn btn-secondary btn-sm" data-act="sync-reset"${syncTabGate() || gate('reset the cloud copy')}>${ic('trash')} Reset Cloud Copy</button>
          <button class="btn btn-ghost btn-sm" data-act="sync-off"${syncTabGate()}>${ic('x')} Turn Off Device Sync</button>
        </div>
      </div>
    </div>`;
  }

  /* The Security Flags card (Settings). Visible to everyone; clearing it needs Admin Mode. Reads the
     security_flags table directly (the same way Recent Assistant Changes reads change_log): it holds
     no copy of any text, only when, who, which record and field, and how many characters. */
  const FLAG_RECORDS = {
    people: 'Person', meetings: 'Booking', projects: 'Project', milestones: 'Milestone', instruments: 'Instrument',
    person_instrument_training: 'Training Record', grants: 'Grant', service_entries: 'Service Entry',
    kv: 'Custom Field', project_outputs: 'Research Output'
  };
  const FLAGS_SHOWN = 50;
  function securityFlagsCard() {
    const total = global.DB.row('SELECT COUNT(*) AS c FROM security_flags').c;
    const flags = global.DB.rows('SELECT * FROM security_flags ORDER BY id DESC LIMIT ' + FLAGS_SHOWN);
    const titles = new Map();
    if (flags.length && global.Commands) global.Commands.list().forEach((c) => titles.set(c.name, c.title));
    const when = (at) => { const d = new Date(at); return isNaN(d.getTime()) ? String(at) : d.toLocaleString(); };
    const who = (a) => (a === 'ai' ? 'Assistant' : 'Person at This Computer');
    const record = (f) => (f.entity ? (FLAG_RECORDS[f.entity] || f.entity) + (f.entity_id != null ? ' #' + f.entity_id : '') : '—');
    return `
    <div class="card mb-16" id="security-flags-card">
      <div class="card-title">${ic('alert')} Security Flags</div>
      <div class="card-body">
        <div class="faint small mb-8">Some characters are not drawn on screen but are there, and can hide text or change the order it reads in. Whatever is typed or sent, they are never stored: each run of them is stored as an underscore (_) and the attempt is listed here. A flag never keeps a copy of the hidden text. The newest 500 flags are kept.</div>
        ${flags.length ? `
        <div class="tbl-wrap"><table class="tbl" id="security-flags-table">
          <thead><tr><th>When</th><th>Who</th><th>What</th><th>Record</th><th>Field</th><th>Hidden Characters</th></tr></thead>
          <tbody>${flags.map((f) => `
            <tr><td class="small">${esc(when(f.at))}</td><td class="small">${esc(who(f.actor))}</td><td class="small">${esc(titles.get(f.command) || f.command)}</td><td class="small">${esc(record(f))}</td><td class="small mono">${esc(f.field || '—')}</td><td class="small">${esc(String(f.count))}</td></tr>`).join('')}
          </tbody>
        </table></div>
        ${total > flags.length ? `<div class="faint small mt-8">Showing the newest ${flags.length} of ${total}.</div>` : ''}
        <button class="btn btn-secondary btn-sm mt-8" data-act="clear-security-flags"${gate('clear the security flags')}>${ic('trash')} Clear Flags</button>
        ` : '<div class="faint small" id="security-flags-empty">Nothing has been flagged.</div>'}
      </div>
    </div>`;
  }

  /* The Booking Tags card (Settings). One-off tags (owner's ruling B18) are tags typed without Admin
     Mode: each is kept on its booking only and is offered nowhere else. This card lists them in their
     own group with the number of bookings using each; "Keep in List" promotes one to an ordinary
     term and needs Admin Mode. */
  function bookingTagsCard() {
    const listed = global.DB.bookingTagCounts();
    const oneOff = global.DB.oneOffTags();
    const bookings = (n) => `${n} booking${n === 1 ? '' : 's'}`;
    return `
    <div class="card mb-16" id="booking-tags-card">
      <div class="card-title">${ic('tag')} Booking Tags</div>
      <div class="card-body">
        <div class="faint small mb-8">A new tag typed while saving a booking joins the list below, which every tag picker offers, only when Admin Mode is on. Without Admin Mode (and always for the assistant) it is a one-off tag: it stays on that booking, is offered nowhere else, and disappears when no booking uses it.</div>
        <div style="font-weight:600" class="mb-8">Tag List</div>
        ${listed.length ? `<div class="chips mb-8" id="booking-tags-listed">${listed.map((t) => `<span class="chip">${esc(t.tag)} <span class="faint">×${t.count}</span></span>`).join('')}</div>` : '<div class="faint small mb-8" id="booking-tags-listed">No tags yet.</div>'}
        <div style="font-weight:600" class="mb-8">One-Off Tags</div>
        ${oneOff.length ? `
        <div class="ar-list" id="booking-tags-oneoff">
          ${oneOff.map((t) => `<div class="ar-row"><div class="ar-k">${esc(t.tag)}</div><div class="ar-v row"><span class="grow small">${esc(bookings(t.count))}</span><button class="btn btn-secondary btn-sm" data-act="keep-tag" data-tag="${esc(t.tag)}"${gate('keep a one-off tag in the list')}>${ic('check')} Keep in List</button></div></div>`).join('')}
        </div>` : '<div class="faint small" id="booking-tags-oneoff">No one-off tags.</div>'}
      </div>
    </div>`;
  }

  /* The Lists card (Settings, 1.18.0): every managed list a term can be added to (`Commands.addableLists`, the same lists `lists.add` accepts), its
     terms as they are now, and a box with an Add Term button. The button calls the `lists.add` command (nothing here writes), so the card, the dialogs'
     "+ Add New" and the assistant obey one rule. Needs Admin Mode like every Settings card: the controls are drawn disabled until it is on. */
  function listsCard() {
    const lists = global.Commands.addableLists();
    return `
    <div class="card mb-16" id="lists-card">
      <div class="card-title">${ic('tag')} Lists</div>
      <div class="card-body">
        <div class="faint small mb-8">The choices offered in forms, such as a modality or a funding source. Type a new term and press Add Term; it is then offered everywhere that list is used. A term that is already on the list, or the word Other, cannot be added. A term cannot be removed from here.</div>
        ${adminNote('Adding a term to a list needs Admin Mode.', 'lists-admin-note')}
        ${lists.map((l) => {
          const terms = global.DB.vocabList(l.category).filter((t) => t !== 'Other');
          return `
        <div class="field mb-16" data-list="${esc(l.name)}">
          <label for="lists-input-${esc(l.name)}" style="font-weight:600">${esc(l.label)}</label>
          <div class="chips mb-8" id="lists-terms-${esc(l.name)}">${terms.length ? terms.map((t) => `<span class="chip">${esc(global.UI.visibleText(t))}</span>`).join('') : '<span class="faint small">No terms yet.</span>'}</div>
          <div class="row">
            <input class="input grow" id="lists-input-${esc(l.name)}" placeholder="New ${esc(l.label)} term" autocomplete="off"${gateField('add a term to a list')} />
            <button class="btn btn-secondary btn-sm" data-act="lists-add" data-list="${esc(l.name)}"${gate('add a term to a list')}>${ic('plus')} Add Term</button>
          </div>
        </div>`;
        }).join('')}
      </div>
    </div>`;
  }

  function settings() {
    const hideStartup = UI.storage.getItem('crm-hide-startup-modal') === '1';
    const autoBackupEnabled = UI.storage.getItem('auto-backup-enabled') !== '0';
    const lastAutoBackup = UI.storage.getItem('last-auto-backup-at');
    const lastAutoBackupLabel = lastAutoBackup ? new Date(lastAutoBackup).toLocaleString() : 'Never yet';
    const folderStatus = (global.App && global.App.autoBackupFolderStatus) || { supported: false, name: null, granted: false };
    const adminOn = UI.storage.getItem('admin-mode') === '1';
    const skipSingleInstrumentPrompt = UI.storage.getItem('skip-single-instrument-prompt') === '1';
    const orgs = global.DB.rows("SELECT DISTINCT organization FROM people WHERE organization IS NOT NULL AND TRIM(organization) != '' ORDER BY organization").map((r) => r.organization);
    const renameOrgs = global.DB.listAllOrgNames(); // includes orgs that only show up in group_discounts/meetings.group_org
    const grants = global.DB.rows(`
      SELECT g.*, (SELECT COUNT(*) FROM grant_users gu WHERE gu.grant_id = g.id) as user_count
      FROM grants g ORDER BY g.is_retired ASC, g.name ASC`);
    const grantDisplay = global.DB.getConfig('grant_display', 'name');
    const assistant = assistantCard();
    const deviceSync = deviceSyncCard();
    const securityFlags = securityFlagsCard();
    const bookingTags = bookingTagsCard();
    const listsSettings = listsCard();
    const tiers = global.DB.rows(`
      SELECT t.*, (SELECT COUNT(*) FROM group_tiers gt WHERE gt.tier_id = t.id) as group_count,
             (SELECT COUNT(*) FROM meetings m WHERE m.tier_id = t.id) as booking_count
      FROM pricing_tiers t ORDER BY t.is_retired ASC, t.name ASC`);
    // One row per booking category (built-ins plus any facility-added vocab term) — an unlisted
    // category simply hasn't been given a row yet, and DB.categoryPolicy's {100, false} default
    // reproduces exactly what booking billing did before this feature existed.
    const bookingCategories = global.DB.vocabList('BOOKING_CATEGORY');
    const categoryPolicies = bookingCategories.map((cat) => Object.assign({ category: cat }, global.DB.getCategoryPolicyRaw(cat)));

    return `
    ${adminNote('Changing the facility\u2019s settings, or clearing or restoring its data, needs Admin Mode.', 'settings-admin-note')}
    <div class="card mb-16">
      <div class="card-title">${ic('settings')} Preferences</div>
      <div class="card-body">
        <div class="row mb-8">
          <div class="grow">
            <div style="font-weight:600">Startup Welcome Screen</div>
            <div class="faint small">Show the welcome screen, offering "Demo Sandbox &amp; Walkthrough" or "Start Fresh (Empty Workspace)", when the app opens.</div>
          </div>
          <label class="row" style="cursor:pointer;gap:8px">
            <input type="checkbox" id="pref-hide-startup" ${hideStartup ? 'checked' : ''} onchange="UI.storage.setItem('crm-hide-startup-modal', this.checked ? '1' : '0'); UI.toast('Startup preference updated');" />
            <span class="small font-medium">Don't show on startup</span>
          </label>
        </div>
        <div class="row mb-8">
          <div class="grow">
            <div style="font-weight:600">Single-Instrument Booking Prompt</div>
            <div class="faint small">Ask whether to lock a booking to one instrument the first time you pick one for it. Turned off automatically if you tick "Don't ask me again" on that prompt.</div>
          </div>
          <label class="row" style="cursor:pointer;gap:8px">
            <input type="checkbox" id="pref-single-instrument-prompt" ${!skipSingleInstrumentPrompt ? 'checked' : ''} onchange="UI.storage.setItem('skip-single-instrument-prompt', this.checked ? '0' : '1'); UI.toast('Preference updated');" />
            <span class="small font-medium">Ask about single-instrument bookings</span>
          </label>
        </div>
      </div>
    </div>

    <div class="card mb-16">
      <div class="card-title">${ic('sparkles')} Sample Data &amp; Walkthrough</div>
      <div class="card-body">
        <div class="row mb-8">
          <div class="grow">
            <div style="font-weight:600">Facility Sandbox &amp; Guided Tour</div>
            <div class="faint small">Load a complete multi-modality research dataset (projects, PIs, microscopes, milestones, meetings, calendar events) or start the guided tour.</div>
          </div>
        </div>
        <div class="row mt-8" style="gap:10px;flex-wrap:wrap">
          <button class="btn btn-secondary btn-sm" data-act="open-startup-modal">${ic('compass')} Open Welcome Screen</button>
          <button class="btn btn-secondary btn-sm" data-act="load-sample-data">${ic('sparkles')} Open Demo Sandbox</button>
          <button class="btn btn-tour btn-sm" data-act="tour">${ic('play')} Launch Guided Tour</button>
          <button class="btn btn-ghost btn-sm text-danger" style="color:var(--danger)" data-act="clear-data"${gate('clear all data')}>${ic('trash')} Clear All Data</button>
        </div>
      </div>
    </div>

    <div class="card mb-16" data-tour="settings-backup">
      <div class="card-title">${ic('folder')} Portable Data &amp; Backups</div>
      <div class="card-body">
        ${global.DB.isReadOnly ? `<div class="row mb-8" style="background:var(--warning-soft);border-radius:8px;padding:8px 10px"><div class="grow small">${ic('alert')} This browser tab is read-only: this database is already open in another tab, so changes made here will not be saved. Close this tab, or use the other one instead.</div></div>` : ''}
        <div class="row mb-8">
          <div class="grow">
            <div style="font-weight:600">Single-File Backup &amp; Recovery</div>
            <div class="faint small">Your entire facility database lives securely in your browser's persistent storage. Export a portable JSON backup anytime for safekeeping or to transfer to another workstation.</div>
          </div>
        </div>
        <div class="row mt-8" style="gap:10px">
          <button class="btn btn-primary btn-sm" data-act="backup">${ic('file')} Export Backup (.json)</button>
          <button class="btn btn-secondary btn-sm" data-act="restore"${gate('restore a backup')}>${ic('external')} Restore from Backup</button>
        </div>
        <div class="divider"></div>
        <div class="row mb-8">
          <div class="grow">
            <div style="font-weight:600">Automatic Daily Backup</div>
            <div class="faint small">Roughly once every 24 hours while the app is open (skipped when there's no data yet). Last automatic backup: ${esc(lastAutoBackupLabel)}</div>
          </div>
          <label class="row" style="cursor:pointer;gap:8px">
            <input type="checkbox" id="pref-auto-backup" ${autoBackupEnabled ? 'checked' : ''} onchange="UI.storage.setItem('auto-backup-enabled', this.checked ? '1' : '0'); UI.toast('Automatic backup preference updated');" />
            <span class="small font-medium">Enabled</span>
          </label>
        </div>
        <div class="row mb-8" style="flex-wrap:wrap">
          <div class="grow">
            <div style="font-weight:600">Silent Backup Folder</div>
            <div class="faint small">${
              !folderStatus.supported
                ? "Not supported in this browser (Chrome/Edge only). Without it, automatic backups use your browser's normal file download — if that shows a save dialog every time, disable \"Ask where to save each file before downloading\" in your browser's download settings for a fully silent experience."
                : folderStatus.name && folderStatus.granted
                ? `Automatic backups write silently into <strong>${esc(folderStatus.name)}</strong> — a full JSON backup plus an XLSX export of every project, milestone, person, instrument and booking — no download prompts.`
                : folderStatus.name && !folderStatus.granted
                ? `Backup folder "${esc(folderStatus.name)}" was configured but needs permission again (this can happen after a browser restart).`
                : 'Not set up. Pick the folder where this app is saved (or any folder) — a "backups" subfolder will be created inside it automatically, and every automatic backup writes a JSON backup and an XLSX export there silently with no download dialog.'
            }</div>
          </div>
          <div class="row" style="gap:8px;flex-wrap:wrap">
            ${!folderStatus.supported ? '' :
              folderStatus.name && folderStatus.granted ? `
                <button class="btn btn-secondary btn-sm" data-act="choose-auto-backup-folder">${ic('folder')} Change Folder</button>
                <button class="btn btn-ghost btn-sm" data-act="disable-auto-backup-folder">${ic('x')} Disable</button>` :
              folderStatus.name && !folderStatus.granted ? `
                <button class="btn btn-primary btn-sm" data-act="regrant-auto-backup-folder">${ic('check')} Re-enable</button>
                <button class="btn btn-ghost btn-sm" data-act="disable-auto-backup-folder">${ic('x')} Disable</button>` :
                `<button class="btn btn-primary btn-sm" data-act="choose-auto-backup-folder">${ic('folder')} Choose App Folder</button>`
            }
          </div>
        </div>
      </div>
    </div>

    <div class="card mb-16">
      <div class="card-title">${ic('tag')} Billing Rates</div>
      <div class="card-body">
        <div class="faint small mb-8">Tax is applied on top of a booking's after-overhead total. Overhead itself is set per Pricing Tier below — a lab/group with no tier assigned (Admin Mode &gt; Group Discounts) prices at the legacy Internal + External overhead sum this app used before named tiers existed. See a booking's "Cost &amp; Time Breakdown" for the full walkthrough.</div>
        <div class="grid cols-2">
          <div class="field"><label>Tax %</label><input type="number" min="0" step="any" class="input" id="cfg-tax" value="${esc(global.DB.getConfigNum('tax_pct', 0))}"${gateField('change the billing rates')} /></div>
          <div class="field"><label>Currency Symbol</label><input class="input" id="cfg-currency" value="${esc(global.DB.getConfig('currency', '$'))}" maxlength="4"${gateField('change the billing rates')} /></div>
        </div>
        <button class="btn btn-primary btn-sm mt-8" data-act="save-billing-rates"${gate('change the billing rates')}>${ic('check')} Save Rates</button>
        <!-- Read-only: the "legacy Internal + External overhead sum" mentioned above and in the
             Pricing Tiers / Group Discounts cards is a resolved number nowhere else on screen —
             show it so the text isn't naming a figure the user can't see. Not editable; those two
             config values have no editor anywhere and this doesn't add one. -->
        <div class="faint small mt-8">Labs with no pricing tier are charged ${esc(String(global.DB.getConfigNum('overhead_internal', 0) + global.DB.getConfigNum('overhead_external', 0)))}% overhead — the Internal + External rates this app used before named tiers. Assign a tier below to replace it.</div>
      </div>
    </div>

    <div class="card mb-16">
      <div class="row mb-8">
        <div class="grow"><span class="card-title">${ic('tag')} Pricing Tiers</span></div>
        <button class="btn btn-primary btn-sm" data-act="add-tier"${gate('add a pricing tier')}>${ic('plus')} Add Tier</button>
      </div>
      <div class="card-body">
        <div class="faint small mb-8">Named overhead tiers a lab/group can be assigned to (see the Group Discounts editor under Admin Mode below), replacing the old flat Internal/External overhead split. An instrument's own rate can also be overridden per tier from its Edit Instrument screen (Admin Mode).</div>
        ${tiers.length ? `
        <div class="tbl-wrap">
          <table class="tbl">
            <thead><tr><th>Name</th><th>Overhead %</th><th title="Labs/groups assigned this tier">Groups</th><th title="Bookings billed under this tier">Bookings</th><th style="text-align:right">Actions</th></tr></thead>
            <tbody>
              ${tiers.map((t) => `
                <tr class="${t.is_retired ? 'row-retired' : ''}">
                  <td style="font-weight:600">${esc(global.UI.retiredName(t.name, t.is_retired))}</td>
                  <td class="mono small">${esc(t.overhead_pct)}%</td>
                  <td><span class="badge neutral">${t.group_count}</span></td>
                  <td><span class="badge neutral">${t.booking_count}</span></td>
                  <td style="text-align:right;white-space:nowrap">
                    <button class="btn btn-ghost btn-xs" data-act="edit-tier" data-id="${t.id}"${gate('edit a pricing tier', 'Edit Tier')}>${ic('edit')}</button>
                    ${t.is_retired
                      ? `<button class="btn btn-ghost btn-xs" data-act="restore-tier" data-id="${t.id}"${gate('restore a pricing tier', 'Restore — make available for new group assignments again')}>${ic('rocket')}</button>`
                      : `<button class="btn btn-ghost btn-xs" data-act="retire-tier" data-id="${t.id}"${gate('retire or delete a pricing tier', 'Retire — keeps every group/booking billed under it')}>${ic('archive')}</button>`}
                  </td>
                </tr>`).join('')}
            </tbody>
          </table>
        </div>` : emptyState('tag', 'No pricing tiers yet', 'Add a tier to assign labs a named overhead rate instead of the legacy Internal/External split.')}
      </div>
    </div>

    <div class="card mb-16">
      <div class="card-title">${ic('tag')} Category Billing</div>
      <div class="card-body">
        <div class="faint small mb-8">What percent of a Facility Staff member's normal rate a booking category bills, and whether that category requires a facility staff assignee at all. Instrument time is unaffected — tiers and discounts already govern that. An existing booking keeps its saved price until it is edited and re-saved — like every other rate in the app, a re-save prices at the rules in force at that moment. Renaming a category updates every booking that uses it; a category can only be removed once no booking uses it. consult, training and assisted session are built into the reports and billing rules and cannot be renamed or removed.</div>
        ${categoryPolicies.map((p) => `
          <div class="row mb-8 cat-policy-row" style="gap:14px;align-items:center;flex-wrap:wrap" data-category="${esc(p.category)}">
            <span class="small font-medium" style="min-width:130px">${esc(p.category)}</span>
            ${global.DB.protectedBookingCategories().includes(p.category) ? '' : `<button class="btn btn-ghost btn-xs" data-act="category-rename" data-category="${esc(p.category)}"${gate('rename a booking category', 'Rename Category')}>${ic('edit')}</button>
            ${global.DB.countBookingCategoryRefs(p.category) > 0 ? '' : `<button class="btn btn-ghost btn-xs" data-act="category-remove" data-category="${esc(p.category)}"${gate('remove a booking category', 'Remove Category')}>${ic('trash')}</button>`}`}
            <div class="field" style="margin:0">
              <label class="small faint">Staff %</label>
              <input type="number" min="0" max="100" step="1" class="input cat-staff-pct" value="${esc(p.staff_pct)}" style="width:90px" ${(p.category === 'training' && p.follow_assisted) || !adminOn ? 'disabled' : ''}${adminOn ? '' : ` data-admin-gate="change category billing" title="${esc(adminHint('change category billing'))}"`} ${p.category === 'assisted session' ? 'oninput="window.App && window.App.syncCategoryBillingHints && window.App.syncCategoryBillingHints()"' : ''} />
            </div>
            <label class="row small" style="gap:6px;align-items:center;cursor:pointer">
              <input type="checkbox" class="cat-requires-staff" ${p.requires_staff ? 'checked' : ''}${gateField('change category billing')} /> Requires facility staff
            </label>
            ${p.category === 'training' ? `
            <label class="row small" style="gap:6px;align-items:center;cursor:pointer">
              <input type="checkbox" class="cat-follow-assisted" ${p.follow_assisted ? 'checked' : ''}${gateField('change category billing')} onchange="window.App && window.App.syncCategoryBillingHints && window.App.syncCategoryBillingHints()" /> Same as assisted session
            </label>
            <span class="cat-follow-hint small faint" ${p.follow_assisted ? '' : 'hidden'}>→ billing at assisted session's ${esc((categoryPolicies.find((q) => q.category === 'assisted session') || { staff_pct: 100 }).staff_pct)}% (the disabled value above is ignored)</span>` : ''}
          </div>`).join('')}
        <button class="btn btn-primary btn-sm mt-8" data-act="save-category-policies"${gate('change category billing')}>${ic('check')} Save Category Billing</button>
      </div>
    </div>

    <div class="card mb-16">
      <div class="row mb-8">
        <div class="grow"><span class="card-title">${ic('tag')} Grants</span></div>
        <button class="btn btn-primary btn-sm" data-act="add-grant"${gate('add a grant')}>${ic('plus')} Add Grant</button>
      </div>
      <div class="card-body">
        <div class="faint small mb-8">Grants are picked on bookings and projects for billing reconciliation. There is no stored grant name on those records — every display resolves fresh through the setting below, so a rename never leaves a stale string behind.</div>
        <div class="row mb-16" style="gap:8px;align-items:flex-end;flex-wrap:wrap">
          <div class="field" style="margin:0;max-width:220px">
            <label>Display Grants By</label>
            <select class="input" id="cfg-grant-display"${gateField('change how grants are displayed')}>
              <option value="name" ${grantDisplay === 'number' ? '' : 'selected'}>Name</option>
              <option value="number" ${grantDisplay === 'number' ? 'selected' : ''}>Number</option>
            </select>
          </div>
          <button class="btn btn-secondary btn-sm" data-act="save-grant-display"${gate('change how grants are displayed')}>${ic('check')} Save Display Setting</button>
        </div>
        ${grants.length ? `
        <div class="tbl-wrap">
          <table class="tbl">
            <thead><tr><th>Name</th><th>Number</th><th>Note</th><th title="People associated with this grant, for reference — bookings and projects are not restricted to them">Allowed Users</th><th style="text-align:right">Actions</th></tr></thead>
            <tbody>
              ${grants.map((g) => `
                <tr class="${g.is_retired ? 'row-retired' : ''}">
                  <td style="font-weight:600">${esc(global.UI.retiredName(g.name, g.is_retired))}</td>
                  <td class="mono small">${esc(g.number || '—')}</td>
                  <td class="faint small">${esc(g.note || '—')}</td>
                  <td><span class="badge neutral">${g.user_count}</span></td>
                  <td style="text-align:right;white-space:nowrap">
                    <button class="btn btn-ghost btn-xs" data-act="edit-grant" data-id="${g.id}"${gate('edit a grant', 'Edit Grant')}>${ic('edit')}</button>
                    ${g.is_retired
                      ? `<button class="btn btn-ghost btn-xs" data-act="restore-grant" data-id="${g.id}"${gate('restore a grant', 'Restore — make available for new work again')}>${ic('rocket')}</button>`
                      : `<button class="btn btn-ghost btn-xs" data-act="retire-grant" data-id="${g.id}"${gate('retire or delete a grant', 'Retire — keeps every project/booking billed against it')}>${ic('archive')}</button>`}
                  </td>
                </tr>`).join('')}
            </tbody>
          </table>
        </div>
        <div class="faint small mt-8">Allowed Users is for your own reference — it does not restrict who can pick this grant on a project or booking.</div>` : emptyState('tag', 'No grants yet', 'Add a grant to make it pickable on projects and bookings.')}
      </div>
    </div>

    <div class="card mb-16">
      <div class="card-title">${ic('clock')} Cancellation Billing Rules</div>
      <div class="card-body">
        <div class="faint small mb-8">Controls whether a booking's cost still counts toward Project Costs when it's cancelled, based on whether the cancellation happens before or after the booking's scheduled start time. Admin Mode can still override this per booking for after-start cancellations.</div>
        <div class="grid cols-2">
          <div class="field">
            <label>Cancelling Before Start Time</label>
            <select class="input" id="cfg-cancel-before-charge"${gateField('change the cancellation rules')}>
              <option value="0" ${global.DB.getConfigNum('cancel_before_start_charge', 0) === 1 ? '' : 'selected'}>Charge Dropped</option>
              <option value="1" ${global.DB.getConfigNum('cancel_before_start_charge', 0) === 1 ? 'selected' : ''}>Charge Kept</option>
            </select>
          </div>
          <div class="field">
            <label>Cancelling After Start Time</label>
            <select class="input" id="cfg-cancel-after-charge"${gateField('change the cancellation rules')}>
              <option value="0" ${global.DB.getConfigNum('cancel_after_start_charge', 1) === 1 ? '' : 'selected'}>Charge Dropped</option>
              <option value="1" ${global.DB.getConfigNum('cancel_after_start_charge', 1) === 1 ? 'selected' : ''}>Charge Kept</option>
            </select>
          </div>
        </div>
        ${adminOn ? '' : '<div class="faint small mt-8" id="cfg-cancel-admin-hint">Turn on Admin Mode to change these rules.</div>'}
        <button class="btn btn-primary btn-sm mt-8" data-act="save-cancellation-rules"${gate('change the cancellation rules')}>${ic('check')} Save Cancellation Rules</button>
      </div>
    </div>

    <div class="card mb-16" id="admin-mode-card">
      <div class="card-title">${ic('settings')} Admin Mode</div>
      <div class="card-body">
        <div class="row mb-8">
          <div class="grow">
            <div style="font-weight:600">Admin Mode (this browser only)</div>
            <div class="faint small">With Admin Mode off you can make, change, cancel and reinstate bookings, and work inside an existing project: its details and status, milestones, team, instruments, custom fields, research outputs and files. Everything on the facility's side needs Admin Mode on: adding and editing people, instruments, training records, grants and service entries; creating, archiving and duplicating projects; every setting on this page; restoring a backup and clearing data; and the manual discount on a booking. This app has no accounts or login, so this is a local safeguard switch, not real access control — anyone using this browser can turn it on. The same switch is in the top bar of every screen.</div>
          </div>
          <label class="row" style="cursor:pointer;gap:8px">
            <input type="checkbox" id="pref-admin-mode" ${adminOn ? 'checked' : ''} data-act="toggle-admin-mode" />
            <span class="small font-medium">${adminOn ? 'On' : 'Off'}</span>
          </label>
        </div>
        <div class="divider"></div>
        <div style="font-weight:600" class="mb-8">Group (Lab / Organization) Discounts &amp; Pricing Tiers</div>
        <div class="faint small mb-8">A standing discount percent per lab, auto-applied on a booking whose project's PI belongs to that lab (see the booking's Cost &amp; Time Breakdown) — applies to time-billed instrument cost only. The tier picks which overhead percent that same booking uses; "No tier (legacy)" keeps pricing at the Internal + External overhead sum from Billing Rates above.</div>
        ${adminOn ? '' : '<div class="faint small mb-8" id="cfg-group-admin-hint">Turn on Admin Mode (the switch in the top bar) to change group discounts and tiers.</div>'}
        ${orgs.length ? orgs.map((org) => {
          const currentTierId = global.DB.getGroupTierId(org);
          const tierOpts = global.DB.rows('SELECT id, name, is_retired FROM pricing_tiers WHERE is_retired=0 OR id=? ORDER BY is_retired, name', [currentTierId || 0]);
          return `
          <div class="row mb-8" style="gap:8px;align-items:center;flex-wrap:wrap">
            <span class="grow small">${esc(org)}</span>
            <select class="input group-tier-select" data-org="${esc(org)}" style="width:170px" data-tooltip="Pricing tier — decides this lab's overhead percent"${gateField('change group discounts and tiers')}>
              <option value="">-- No tier (legacy) --</option>
              ${tierOpts.map((t) => `<option value="${t.id}" ${t.id === currentTierId ? 'selected' : ''}>${esc(global.UI.retiredName(t.name, t.is_retired))}</option>`).join('')}
            </select>
            <input type="number" min="0" max="100" step="1" class="input group-discount-input" data-org="${esc(org)}" value="${esc(global.DB.getGroupDiscount(org))}" style="width:80px" data-tooltip="Standing discount %"${gateField('change group discounts and tiers')} />
            <span class="faint small">% disc</span>
          </div>`; }).join('') : '<div class="faint small">No labs/organizations on record yet — add people with a Lab / Group / Company to set discounts and tiers for them.</div>'}
        ${orgs.length ? `<button class="btn btn-primary btn-sm mt-8" data-act="save-group-discounts"${gate('change group discounts and tiers')}>${ic('check')} Save Group Discounts &amp; Tiers</button>` : ''}
        <div class="divider"></div>
        <div style="font-weight:600" class="mb-8">Rename / Merge Lab</div>
        <div class="faint small mb-8">Labs are free-text names, so a typo forks a duplicate with its own discount row, pricing tier assignment and Reports line. Rename one everywhere at once — or merge it into an existing name if that name is already in use.</div>
        ${renameOrgs.length ? `
        <div class="row" style="gap:8px;align-items:flex-end;flex-wrap:wrap">
          <div class="field" style="margin:0">
            <label>Existing Name</label>
            <select class="input" id="rename-org-from" style="min-width:200px"${gateField('rename or merge a lab')}>
              ${renameOrgs.map((o) => `<option value="${esc(o)}">${esc(o)}</option>`).join('')}
            </select>
          </div>
          <div class="field" style="margin:0">
            <label>New Name</label>
            <input class="input" id="rename-org-to" placeholder="e.g. Bio-Photonics Lab" style="min-width:200px"${gateField('rename or merge a lab')} />
          </div>
          <button class="btn btn-primary btn-sm" data-act="rename-org"${gate('rename or merge a lab')}>${ic('edit')} Rename</button>
        </div>` : '<div class="faint small">No labs/organizations on record yet.</div>'}
      </div>
    </div>

    ${deviceSync}${assistant}

    ${bookingTags}
    ${listsSettings}

    ${securityFlags}

    <div class="card">
      <div class="card-title">${ic('cpu')} Core Facility Tracker</div>
      <div class="card-body">
        <div class="faint small" style="line-height:1.7">
          <p class="mt-0 mb-8"><strong>Version:</strong> ${esc(global.APP_VERSION || '—')}</p>
          <p class="mb-8"><strong>Platform:</strong> Standalone Portable Web App (Zero Install / Zero Server).</p>
          <p class="mb-8"><strong>Database:</strong> SQLite Engine via WebAssembly/asm.js + IndexedDB persistent storage.</p>
          <p class="mb-8"><strong>Export Engines:</strong> SheetJS (.xlsx), docx (.docx), jsPDF (.pdf).</p>
          <p class="mb-0">Designed for advanced microscopy, bioimaging, and scientific core facilities.</p>
        </div>
      </div>
    </div>`;
  }

  /* ---------------- Empty state ---------------- */
  function emptyState(icName, t, s) {
    return `<div class="empty"><div class="ic">${ic(icName)}</div><div class="t">${esc(t)}</div><div class="s">${esc(s)}</div></div>`;
  }

  global.Views = {
    dashboard,
    projects,
    setProjectFilter,
    projectDetail,
    people,
    setPeopleFilter,
    personDetail,
    instruments,
    instrumentDetail,
    setInstrumentFilter,
    calendar,
    setCalMode,
    settings,
    emptyState,
    // Admin Mode helpers (see the block near the top): reports.js and app.js draw their own gated controls with them.
    adminOn,
    adminHint,
    adminGate: gate,
    adminGateField: gateField,
    adminNote,
    assistantCard,
    deviceSyncCard,
    googleClientIdProblem,
    googleClientIdSaved,
    GOOGLE_CLIENT_ID_KEY,
    syncStateText,
    syncStorageName,
    syncChosenConnection,
    SYNC_CONNECTION_KEY,
    syncStatusArea,
    syncRoundTimeLeft,
    syncTimeLeftWords,
    syncTimeLeftLabel,
    syncProgressLabel,
    syncProgressText,
    navCalendar,
    calToday,
    statusBadge,
    typeBadge,
    // Hour-grid layout helpers factored out of the week calendar, reused by the per-instrument
    // resource timeline (calendarTimeline, roadmap 1.4): time->px, an event's {top,height} block,
    // and hour-row markup.
    calLayout: {
      HOUR_PX: CAL_HOUR_PX,
      DAY_HOURS: CAL_DAY_HOURS,
      timeToPx: calTimeToPx,
      eventBlockLayout: calEventBlockLayout,
      hourLabelsHtml: calHourLabelsHtml,
      hourSlotsHtml: calHourSlotsHtml
    }
  };

})(window);
