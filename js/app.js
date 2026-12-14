/* app.js — router, modals with inline person creation, organization reuse, collapsible sidebar & action dispatcher */
(function (global) {
  'use strict';
  const Views = global.Views, UI = global.UI, DB = global.DB, Exports = global.Exports, Reports = global.Reports;
  const C = global.CONST, esc = UI.esc, ic = UI.icon;
  const ctx = { route: 'dashboard', project: null, person: null, instrument: null };

  let _personSavedCallback = null;
  const autoBackupFolderStatus = { supported: false, name: null, granted: false };

  global.App = {
    boot: boot,
    route: route,
    refresh: refresh,
    // The assistant's approval dialog saves a request the person EDITED through the app's own command path (js/bridge.js runEdited).
    runCommand: runCommand,
    get project() { return ctx.project; },
    get autoBackupFolderStatus() { return autoBackupFolderStatus; },
    onSaving() { UI.setSavedState('pending'); },
    onSaved() { UI.setSavedState('saved'); },
    // H3: an autosave rejection used to be swallowed by a console.error only — no toast, no
    // change to the saved-dot, and nothing ever retried it. Now the dot shows the failure
    // persistently (it stays until a save actually succeeds) and a toast calls it out once; the
    // retry itself lives in db.js (dirty stays true, so the next markDirty() tries again).
    // Red-team D: db.js now retries a failed save on its own (a backoff timer, not just the next
    // edit), and reports whether this is the FIRST failure of a streak or a repeat of one already
    // reported — only toast on the first, so a save that keeps failing for a while doesn't spam a
    // toast every retry; the dot stays in its error state the whole time regardless.
    onSaveFailed(err, opts) {
      UI.setSavedState('error');
      if (!opts || !opts.repeat) {
        UI.toast('Your last change could not be saved to this browser. It will keep retrying.', 'error');
      }
    },
    // H2: told by DB's multi-tab guard that a second tab has this same database open. A read-only
    // tab's writes are actually refused (see db.js's assertWritable, called from run()/
    // clearAllData()) — this just keeps the UI in step with that: the saved-dot label, a
    // persistent banner (so the state can't be missed the way a toast alone could), and, on
    // promotion (this tab going from read-only back to writable after reloading the other tab's
    // last save from disk — see db.js's reloadFromDiskAndPromote), closing any open modal (it may
    // hold form state built from the now-replaced in-memory database) and re-rendering the current
    // screen from the fresh copy.
    onMultiTabState(readOnly, opts) {
      UI.setSavedState(readOnly ? 'readonly' : 'saved');
      // Device sync runs only in the tab that may write: a tab that lost that stops syncing at its next step, and a tab that gained it
      // starts (see onSyncTabChange).
      onSyncTabChange(readOnly, opts);
      if (readOnly) {
        showReadOnlyTabBanner();
        // `promoteFailed` means this tab was ALREADY read-only and just failed another attempt to
        // catch up to the leader that closed — db.js already toasted that (once per failure
        // streak, see its own `repeat` check). "This database is already open in another tab"
        // would be actively wrong here: no other tab is holding it open, this one just hasn't
        // finished switching over yet.
        if (!opts || !opts.promoteFailed) {
          UI.toast('This database is already open in another tab. This tab is read-only — changes here will not be saved.', 'error');
        }
      } else {
        hideReadOnlyTabBanner();
        if (opts && opts.promoted) {
          UI.closeAllModals();
          UI.toast('The other tab closed. This tab can now save changes.');
          refresh();
        }
      }
    },
    syncCategoryBillingHints: syncCategoryBillingHints,
  };

  const TITLES = {
    dashboard: 'Dashboard',
    projects: 'Projects Registry',
    project: 'Project Details',
    person: 'Person Profile',
    instrument: 'Instrument Profile',
    people: 'People, Labs &amp; Researchers',
    instruments: 'Core Instruments',
    calendar: 'Schedule &amp; Milestones',
    reports: 'Reports &amp; Utilization',
    settings: 'Settings &amp; Portable Data'
  };

  /* ---------------- Helper: Organization / Department value lists ---------------- */
  function distinctPeopleCol(col) {
    return DB.rows(`SELECT DISTINCT ${col} AS v FROM people WHERE ${col} IS NOT NULL AND TRIM(${col}) != '' ORDER BY ${col}`).map((r) => r.v);
  }
  // Case-preserving union of two name lists (people-table values plus facility-registered vocab
  // terms that no person has been assigned to yet) — a value entered via "+ Add New" now shows up
  // everywhere immediately instead of only after a person is actually saved with it.
  function unionNames(a, b) {
    const seen = new Set(a.map((v) => v.toLowerCase()));
    const out = a.slice();
    for (const v of b) { if (!seen.has(v.toLowerCase())) { seen.add(v.toLowerCase()); out.push(v); } }
    return out.sort((x, y) => x.localeCompare(y));
  }
  function orgNames() { return unionNames(distinctPeopleCol('organization'), DB.vocabList('ORG')); }
  function deptNames() { return unionNames(distinctPeopleCol('department'), DB.vocabList('DEPT')); }
  // Free-text tags input backed by a picker (mountTagPicker, near mountTokenPicker) — unlike
  // vocabField/listPickerField this never forces a single selection, since a booking can carry
  // several comma-separated tags at once. Same label text as the project dialogs' Tags field.
  function tagsField(id, value) {
    return `
    <div class="field"><label>Tags</label>
      <div class="tag-picker" data-for="${id}">
        <div class="token-list"></div>
        <input type="text" class="input tag-search" placeholder="Search or create a tag…" autocomplete="off" aria-label="Search or create a tag" />
        <div class="tag-dropdown" hidden></div>
        <input type="hidden" id="${id}" value="${esc(value)}" />
      </div>
      ${isAdminMode() ? '' : '<div class="faint small mt-8" data-tag-hint>A new tag you type here is kept on this booking only. Only Admin Mode can add a tag to the list.</div>'}
    </div>`;
  }

  /* ---------------- Helper: Editable Vocabulary Dropdowns ----------------
     A <select> backed by DB.vocabList(category) (built-in CONST terms plus any
     facility-added ones, with "Other" always sorted last) plus a "+ Add New" button.
     Picking "Other" is itself a trigger, not a storable value — both it and the button
     open the same small nested modal, persist the term via DB.addVocab, and inject+select
     it in the still-open parent select — no reload / re-render of the parent modal needed.
     The select's own change is caught by a global delegated listener (see wireGlobal),
     keyed off the "vocab-select" class plus its data-cat/data-label attributes, so this
     works in every modal without each one having to wire it individually. */
  function vocabField({ category, id, selected = '', label, required = false, placeholder = '-- Select --' }) {
    const opts = DB.vocabList(category);
    // A record's current value may predate this vocab list (older data, or a value entered
    // before this category existed) — always render it as a selectable option so saving the
    // form again can't silently blank the field out just because it's an "unknown" term. That
    // includes a stored "Other" on a list that has no such term (Status has none): the record
    // holds it, so the select must too. Showing it selected does not trigger the "+ Add New"
    // flow — that runs only when the person changes the select to "Other".
    if (selected && !opts.includes(selected)) opts.push(selected);
    return `
    <div class="field">
      <div class="field-vocab-head">
        <label title="${esc(label)}">${esc(label)}${required ? ' *' : ''}</label>
        <button type="button" class="btn btn-secondary btn-sm vocab-add-btn" data-act="vocab-add" data-cat="${category}" data-target="${id}" data-label="${esc(label)}"${gateTip('add a new list term', 'Add a new ' + label)}>${ic('plus')} Add<span class="vab-more"> New</span></button>
      </div>
      <select class="input vocab-select" id="${id}" data-cat="${category}" data-label="${esc(label)}" data-prev="${esc(selected)}">
        <option value="">${placeholder}</option>
        ${opts.map((o) => `<option value="${esc(o)}" ${o === selected ? 'selected' : ''}>${esc(UI.visibleText(o))}</option>`).join('')}
      </select>
    </div>`;
  }

  /* ---------------- Helper: free-list <select> + "Add New" ----------------
     For fields whose values are distinct strings already in the data (Lab / Group, Department)
     PLUS any facility-registered vocab term (category 'ORG' / 'DEPT') nobody's been assigned to
     yet — see orgNames/deptNames above. Mirrors the vocab dropdown UX: a <select> of known values
     plus a "+ Add New" button that opens a tiny nested modal, then injects+selects the new
     value in the still-open parent form. `data-list` names the modal title; `category`, when
     given, is also persisted to the vocab table immediately (see listAddSave) so it shows up in
     every other Lab/Group or Department picker right away, not only once a person is saved with it. */
  function listPickerField({ id, label, values, selected = '', modalTitle, category }) {
    const opts = values.slice();
    if (selected && !opts.includes(selected)) opts.push(selected);
    return `
    <div class="field">
      <div class="field-vocab-head">
        <label>${esc(label)}</label>
        <button type="button" class="btn btn-secondary btn-sm vocab-add-btn" data-act="list-add" data-target="${id}" data-title="${esc(modalTitle || label)}" data-cat="${esc(category || '')}"${gateTip('add a new list term', 'Register a new ' + label)}>${ic('plus')} Add<span class="vab-more"> New</span></button>
      </div>
      <select class="input" id="${id}">
        <option value="">— None —</option>
        ${opts.map((o) => `<option value="${esc(o)}" ${o === selected ? 'selected' : ''}>${esc(UI.visibleText(o, { edges: true }))}</option>`).join('')}
      </select>
    </div>`;
  }

  function openAddListValue(targetId, title, category) {
    UI.openModal(`
      <div class="head"><span class="modal-title">${ic('plus')} Add New ${esc(title || 'Value')}</span></div>
      <div class="body"><div class="stack">
        <div class="field"><label>${esc(title || 'Value')} *</label><input class="input" id="list-new-value" placeholder="e.g. ${esc(title || 'Value')}" /></div>
      </div></div>
      <div class="foot">
        <button class="btn btn-secondary" data-act="close">Cancel</button>
        <button class="btn btn-primary" data-act="list-save" data-target="${targetId}" data-cat="${esc(category || '')}">Add</button>
      </div>`, (m) => { const i = m.querySelector('#list-new-value'); if (i) i.focus(); });
  }

  function listAddSave(targetId, category) {
    if (!requireAdmin('add a new list term')) return;
    const dims = document.querySelectorAll('.modal-dim');
    const topDim = dims[dims.length - 1];
    if (!topDim) return;
    const value = topDim.querySelector('#list-new-value').value.trim();
    if (!value) { UI.toast('A value is required', 'error'); return; }
    UI.closeDim(topDim);

    // Persist immediately so it survives even if this form is abandoned without saving — unlike
    // the vocab dropdowns' categories, ORG/DEPT have no CONST built-ins, so vocabList('ORG'/'DEPT')
    // simply returns whatever's been registered here plus whatever's already on a person record.
    if (category) DB.addVocab(category, value);

    const parentDims = document.querySelectorAll('.modal-dim');
    const parentDim = parentDims[parentDims.length - 1];
    const select = parentDim ? parentDim.querySelector('#' + targetId) : null;
    if (select) {
      let opt = [...select.options].find((o) => o.value === value);
      if (!opt) {
        opt = document.createElement('option');
        opt.value = value;
        opt.textContent = value;
        select.appendChild(opt);
      }
      opt.selected = true;
    }
    UI.toast(`Added "${value}"`);
  }

  function openAddVocab(category, targetId, label) {
    UI.openModal(`
      <div class="head"><span class="modal-title">${ic('plus')} Add New ${esc(label || category)}</span></div>
      <div class="body"><div class="stack">
        <div class="field"><label>${esc(label || category)} *</label><input class="input" id="vocab-new-value" placeholder="e.g. ${esc(label || category)}" /></div>
      </div></div>
      <div class="foot">
        <button class="btn btn-secondary" data-act="close">Cancel</button>
        <button class="btn btn-primary" data-act="vocab-save" data-cat="${category}" data-target="${targetId}">Add</button>
      </div>`, (m) => {
      const input = m.querySelector('#vocab-new-value');
      if (input) input.focus();
    });
  }

  // "+ Add New" in a form (1.18.0): the term is added by the `lists.add` command (the rule, the Admin Mode check and the change history are
  // its), then put in the still-open form's select. A term the list already has is not an error here: the person wanted it chosen, so it is
  // chosen (the toast still says it was there).
  async function vocabSave(category, targetId) {
    if (!requireAdmin('add a new list term')) return;
    const dims = document.querySelectorAll('.modal-dim');
    const topDim = dims[dims.length - 1];
    if (!topDim) return;
    const typed = topDim.querySelector('#vocab-new-value').value.trim();
    if (!typed) { UI.toast('A value is required', 'error'); return; }
    const list = Commands.addableLists().find((l) => l.category === category);
    if (!list) { UI.toast('A term cannot be added to that list here', 'error'); return; }
    let exists = false;
    const res = await runCommand('lists.add', { name: list.name, value: typed }, { onError: (e) => { exists = e.code === 'already-on-list'; } });
    if (!res && !exists) return;
    // The term as the list spells it now (the command trims it and, for a hidden built-in, brings the built-in's own spelling back).
    const value = DB.vocabList(category).find((t) => t !== 'Other' && Commands.foldLoose(t) === Commands.foldLoose(typed)) || typed;
    UI.closeDim(topDim);

    const parentDims = document.querySelectorAll('.modal-dim');
    const parentDim = parentDims[parentDims.length - 1];
    const select = parentDim ? parentDim.querySelector('#' + targetId) : null;
    if (select) {
      const already = [...select.options].find((o) => o.value === value);
      if (already) {
        already.selected = true;
      } else if (exists) {
        // The term is on the list but this select does not offer it (the role list leaves "Principal Investigator" out: that role is the
        // project's PI field). Selecting it would only be refused on Save, so the select is left as it was and the person is told why.
        UI.toast(`"${value}" is already on the list, but it cannot be chosen here`, 'error');
        return;
      } else {
        const opt = document.createElement('option');
        opt.value = value;
        opt.textContent = value;
        opt.selected = true;
        // Keep "Other" last: insert the new term before it rather than appending after.
        const otherOpt = [...select.options].find((o) => o.value === 'Other');
        select.insertBefore(opt, otherOpt || null);
      }
      select.dataset.prev = value;
      // Setting .selected/.value programmatically never fires a native 'change' event, but a
      // listener bound to this select (e.g. the Research Outputs Type field's
      // applyOutputTypeFields wiring) needs to react exactly as if the visitor had picked the
      // new option themselves — dispatch one so "+ Add New" and a manual selection stay
      // indistinguishable to anything listening on this select.
      select.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      // No parent <select> to inject into (e.g. the project page's "+ Add status" button,
      // which isn't a dropdown) — refresh the page underneath so the new term shows up
      // immediately (the modal itself is a separate overlay and is unaffected by this).
      refresh();
    }
    if (res) UI.toast(`Added "${value}"`);
  }

  // The Lists card's Add Term button (Settings): the same command, the term typed in that list's own box.
  async function addListTerm(name) {
    if (!requireAdmin('add a term to a list')) return;
    const input = document.getElementById('lists-input-' + name);
    if (!input) return;
    const typed = input.value.trim();
    if (!typed) { input.classList.add('is-invalid'); UI.toast('A value is required', 'error'); return; }
    const res = await runCommand('lists.add', { name, value: typed }, { onError: () => input.classList.add('is-invalid') });
    if (!res) return;
    UI.toast(res.message);
    refresh();
  }

  /* ---------------- Shell ---------------- */
  function renderShell() {
    const isCollapsed = UI.storage.getItem('sidebar-collapsed') === '1';

    document.getElementById('app').innerHTML = `
      <div class="app">
        <aside class="sidebar ${isCollapsed ? 'collapsed' : ''}" id="app-sidebar">
          <div class="brand">
            <div class="logo">${ic('cpu')}</div>
            <div style="min-width:0;flex:1">
              <div class="name">Core Facility Tracker</div>
              <div class="sub">Bioimaging Facility</div>
            </div>
            <button class="sidebar-collapse-btn" data-act="toggle-sidebar" title="Toggle Sidebar Width">
              ${ic(isCollapsed ? 'expand' : 'collapse')}
            </button>
          </div>
          <nav class="nav">
            <div class="nav-item" data-nav="dashboard" title="Overview &amp; Metrics">${ic('home')}<span class="lbl">Dashboard</span></div>
            <div class="nav-item" data-nav="projects" title="Project Registry">${ic('folder')}<span class="lbl">Projects</span></div>
            <div class="nav-item" data-nav="people" title="Researchers &amp; Labs">${ic('users')}<span class="lbl">People &amp; Labs</span></div>
            <div class="nav-item" data-nav="instruments" title="Facility Equipment">${ic('cpu')}<span class="lbl">Instruments</span></div>
            <div class="nav-item" data-nav="calendar" title="Bookings &amp; Milestones">${ic('calendar')}<span class="lbl">Calendar</span></div>
            <div class="nav-item" data-nav="reports" title="Usage &amp; Billing Reports">${ic('clock')}<span class="lbl">Reports</span></div>
          </nav>
          <div class="nav-spacer"></div>
          <div class="sidebar-foot">
            <button class="btn btn-primary btn-sm" data-act="new-project" title="Initiate Project">${ic('plus')}<span class="lbl">New Project</span></button>
            <button class="btn btn-tour btn-sm" data-act="tour" title="Interactive Guided Tour">${ic('play')}<span class="lbl">Tour</span></button>
            <button class="btn btn-secondary btn-sm sidebar-theme-btn" data-act="theme-toggle" title="Switch Appearance"></button>
            <button class="btn btn-secondary btn-sm sidebar-settings-btn" data-nav="settings" title="Backups &amp; Settings">${ic('gear')}<span class="lbl">Settings</span></button>
            <a class="btn btn-secondary btn-sm sidebar-manual-btn" href="https://daniel-waiger.github.io/Core-Facility-CRM/docs/manual/" target="_blank" rel="noopener noreferrer" title="User manual — how to use every feature">${ic('book')}<span class="lbl">Manual</span></a>
            <a class="btn btn-mango btn-sm sidebar-relnotes-btn" href="https://daniel-waiger.github.io/Core-Facility-CRM/docs/" target="_blank" rel="noopener noreferrer" title="What&#39;s new — release notes">${ic('sparkles')}<span class="lbl">Release Notes</span></a>
          </div>
        </aside>
        <div class="main">
          <div class="topbar">
            <span class="title" id="page-title" tabindex="-1">Dashboard</span>
            <div class="grow"></div>
            <button type="button" class="admin-switch" id="admin-switch" role="switch" aria-checked="false" data-act="toggle-admin-mode">
              <span class="admin-switch-track" aria-hidden="true"><span class="admin-switch-thumb"></span></span>
              <span class="admin-switch-label">Admin Mode</span><span class="admin-switch-state">Off</span>
            </button>
            <span class="saved-dot" id="saved-state" data-tooltip="Your changes save automatically to this browser"><span class="dot"></span><span class="txt">Saved</span></span>
          </div>
          <div class="main-inner" id="view"></div>
        </div>
      </div>`;

    document.querySelectorAll('[data-nav]').forEach((n) => (n.onclick = () => route(n.dataset.nav)));
    UI.updateThemeToggleButtons(document.documentElement.getAttribute('data-theme') || 'light');
    paintAdminMode();
  }

  // The always-visible Admin Mode switch and the one sidebar button that depends on it. Called when
  // the shell is drawn and whenever the switch is flipped; the screen itself is redrawn by refresh().
  function paintAdminMode() {
    const on = isAdminMode();
    const sw = document.getElementById('admin-switch');
    if (sw) {
      sw.setAttribute('aria-checked', on ? 'true' : 'false');
      const state = sw.querySelector('.admin-switch-state');
      if (state) state.textContent = on ? 'On' : 'Off';
      sw.title = on
        ? 'Admin Mode is on: the facility\u2019s people, instruments, grants and settings can be changed. Click to turn it off.'
        : 'Admin Mode is off: only bookings and the work inside existing projects can be changed. Click to turn it on.';
    }
    // Buttons outside the screen that depend on it: [selector, what it does, its usual tooltip].
    [['.sidebar-foot [data-act="new-project"]', 'create a project', 'Initiate Project'],
      ['#demo-session-banner [data-act="reset-demo-sandbox"]', 'reset the demo sandbox', '']].forEach(([sel, what, tip]) => {
      const btn = document.querySelector(sel);
      if (!btn) return;
      btn.disabled = !on;
      if (on) {
        btn.removeAttribute('data-admin-gate');
        if (tip) btn.title = tip; else btn.removeAttribute('title');
      } else {
        btn.setAttribute('data-admin-gate', what);
        btn.title = `Turn on Admin Mode (the switch in the top bar) to ${what}.`;
      }
    });
  }

  function toggleSidebar() {
    const sb = document.getElementById('app-sidebar');
    if (!sb) return;
    sb.classList.toggle('collapsed');
    const isCollapsed = sb.classList.contains('collapsed');
    UI.storage.setItem('sidebar-collapsed', isCollapsed ? '1' : '0');
    const collapseBtn = sb.querySelector('.sidebar-collapse-btn');
    if (collapseBtn) collapseBtn.innerHTML = ic(isCollapsed ? 'expand' : 'collapse');
  }

  /* ---------------- Routing ----------------
     The URL hash is the single source of truth for "what screen is showing" so Back/forward
     and reloads work: route() only ever computes a target hash and assigns it to
     location.hash; a `hashchange` listener (installed once, in initRouting) is the one place
     that actually parses a hash and renders. If the computed hash equals the current one
     (e.g. re-clicking the nav item you're already on) assigning it wouldn't fire `hashchange`
     at all, so route() calls applyRoute directly in that case — this is the only path that
     renders without going through the listener, and it never touches location.hash. */
  const HASH_ROUTES = ['dashboard', 'projects', 'people', 'instruments', 'calendar', 'reports', 'settings'];

  function hashFor(name, id) {
    if (name === 'project' && id) return '#/project/' + Number(id);
    if (name === 'person' && id) return '#/person/' + Number(id);
    if (name === 'instrument' && id) return '#/instrument/' + Number(id);
    return HASH_ROUTES.includes(name) ? '#/' + name : '#/dashboard';
  }

  // Returns { name, id } for a recognized hash, or null if the hash doesn't match anything
  // routable (empty, garbage, or a malformed project id) — callers fall back to a default.
  function parseHash(hash) {
    const parts = String(hash || '').replace(/^#\/?/, '').split('/').filter(Boolean);
    if (!parts.length) return null;
    if (parts[0] === 'project') {
      const id = Number(parts[1]);
      return id ? { name: 'project', id } : null;
    }
    if (parts[0] === 'person') {
      const id = Number(parts[1]);
      return id ? { name: 'person', id } : null;
    }
    if (parts[0] === 'instrument') {
      const id = Number(parts[1]);
      return id ? { name: 'instrument', id } : null;
    }
    return HASH_ROUTES.includes(parts[0]) ? { name: parts[0], id: null } : null;
  }

  // `viaReplace`: use location.replace instead of assigning location.hash, so the navigation
  // doesn't add a history entry — the guided tour passes this for its own step-to-step moves,
  // since a Back press mid-tour should leave the tour rather than replaying its screens one by one.
  function route(name, id, viaReplace) {
    const target = hashFor(name, id);
    if (location.hash === target) applyRoute(name, id);
    else if (viaReplace) location.replace(target); // still triggers hashchange -> applyRoute
    else location.hash = target;
  }

  function applyRoute(name, id) {
    ctx.route = name;
    ctx.project = name === 'project' ? Number(id) : null;
    ctx.person = name === 'person' ? Number(id) : null;
    ctx.instrument = name === 'instrument' ? Number(id) : null;
    document.querySelectorAll('[data-nav]').forEach((n) => n.classList.toggle('active', n.dataset.nav === name));
    document.getElementById('page-title').innerHTML = TITLES[name] || 'Dashboard';
    renderView();
    moveFocusToNewScreen();
  }

  // After a genuine route change (never after a same-screen data refresh — those call
  // refresh()/renderView() directly and never reach applyRoute), move focus to the new screen's
  // own heading. Without this, a keyboard or screen-reader user who navigates while focused on a
  // field with no same-id counterpart on the destination screen (renderView's own focus-restore
  // above only reattaches focus when that id still exists) is left on document.body — the DOM's
  // default landing spot once a focused element is removed from the page — with no indication
  // anything happened. Two cases deliberately skip the move: an open modal (its own focus should
  // never be yanked away by a background route change) and a focus target renderView DID
  // successfully restore inside the freshly rendered view (nothing to fix in that case).
  function moveFocusToNewScreen() {
    if (UI.topDim()) return;
    const view = document.getElementById('view');
    if (document.activeElement && view && view.contains(document.activeElement)) return;
    const heading = document.getElementById('page-title');
    if (heading) heading.focus({ preventScroll: true });
  }

  function onHashChange() {
    // A route change makes every open modal stale — a booking/milestone dialog bound to whatever
    // project the previous screen was on, or an id that only made sense there. Rather than let a
    // save silently write against the wrong (or a now-null) context, close them: any draft is
    // abandoned, deliberately, the same way it would be if the user had just closed the tab.
    UI.closeAllModals();
    const parsed = parseHash(location.hash);
    if (!parsed) { location.replace('#/dashboard'); return; }
    if (parsed.name === 'project' && !DB.row('SELECT id FROM projects WHERE id=?', [parsed.id])) {
      location.replace('#/projects'); // stale/deleted project id — fall back, don't crash
      return;
    }
    if (parsed.name === 'person' && !DB.row('SELECT id FROM people WHERE id=?', [parsed.id])) {
      location.replace('#/people'); // stale/deleted person id — fall back, don't crash
      return;
    }
    if (parsed.name === 'instrument' && !DB.row('SELECT id FROM instruments WHERE id=?', [parsed.id])) {
      location.replace('#/instruments'); // stale/deleted instrument id — fall back, don't crash
      return;
    }
    applyRoute(parsed.name, parsed.id);
  }

  // Called once at boot, after the shell/listeners exist. A valid incoming hash (deep link,
  // reload, restored tab) renders that screen; anything else lands on the normal default.
  function initRouting() {
    window.addEventListener('hashchange', onHashChange);
    const parsed = parseHash(location.hash);
    if (parsed && (parsed.name !== 'project' || DB.row('SELECT id FROM projects WHERE id=?', [parsed.id]))
               && (parsed.name !== 'person' || DB.row('SELECT id FROM people WHERE id=?', [parsed.id]))
               && (parsed.name !== 'instrument' || DB.row('SELECT id FROM instruments WHERE id=?', [parsed.id]))) {
      applyRoute(parsed.name, parsed.id);
    } else {
      route('dashboard');
    }
  }

  function renderView() {
    const v = document.getElementById('view');
    const { route: name, project: id } = ctx;

    // Re-rendering replaces the DOM wholesale, which would otherwise steal focus away from
    // whatever the user was typing in (e.g. a live search box) on every keystroke. Capture
    // the focused element's identity + cursor position beforehand and restore it after.
    const active = document.activeElement;
    let focusRestore = null;
    if (active && active.id && v.contains(active)) {
      focusRestore = { id: active.id, selStart: active.selectionStart, selEnd: active.selectionEnd };
    }

    // The top-bar switch and the buttons outside this view follow Admin Mode every time the screen is drawn.
    paintAdminMode();

    v.innerHTML =
      name === 'project' ? Views.projectDetail(id) :
      name === 'person' ? Views.personDetail(ctx.person) :
      name === 'instrument' ? Views.instrumentDetail(ctx.instrument) :
      name === 'projects' ? Views.projects() :
      name === 'dashboard' ? Views.dashboard() :
      name === 'people' ? Views.people() :
      name === 'instruments' ? Views.instruments() :
      name === 'calendar' ? Views.calendar() :
      name === 'reports' ? Reports.render() :
      name === 'settings' ? Views.settings() : '';

    if (name === 'projects') {
      const searchInput = document.getElementById('proj-search');
      if (searchInput) searchInput.oninput = (e) => Views.setProjectFilter({ query: e.target.value });
      const stFilter = document.getElementById('proj-status-filter');
      if (stFilter) stFilter.onchange = (e) => Views.setProjectFilter({ status: e.target.value });
      const prFilter = document.getElementById('proj-priority-filter');
      if (prFilter) prFilter.onchange = (e) => Views.setProjectFilter({ priority: e.target.value });
      const modFilter = document.getElementById('proj-modality-filter');
      if (modFilter) modFilter.onchange = (e) => Views.setProjectFilter({ modality: e.target.value });
      const archivedToggle = document.getElementById('proj-archived-filter');
      if (archivedToggle) archivedToggle.onchange = (e) => Views.setProjectFilter({ showArchived: e.target.checked });
    }

    if (name === 'people') {
      const searchInput = document.getElementById('people-search');
      if (searchInput) searchInput.oninput = (e) => Views.setPeopleFilter({ query: e.target.value });
      const typeFilter = document.getElementById('people-type-filter');
      if (typeFilter) typeFilter.onchange = (e) => Views.setPeopleFilter({ type: e.target.value });
      const retiredToggle = document.getElementById('people-retired-filter');
      if (retiredToggle) retiredToggle.onchange = (e) => Views.setPeopleFilter({ showRetired: e.target.checked });
      const staffToggle = document.getElementById('people-staff-filter');
      if (staffToggle) staffToggle.onchange = (e) => Views.setPeopleFilter({ staffOnly: e.target.checked });
    }

    if (name === 'instruments') {
      const searchInput = document.getElementById('inst-search');
      if (searchInput) searchInput.oninput = (e) => Views.setInstrumentFilter({ query: e.target.value });
      const stFilter = document.getElementById('inst-status-filter');
      if (stFilter) stFilter.onchange = (e) => Views.setInstrumentFilter({ status: e.target.value });
      const kindFilter = document.getElementById('inst-kind-filter');
      if (kindFilter) kindFilter.onchange = (e) => Views.setInstrumentFilter({ kind: e.target.value });
      const instRetiredToggle = document.getElementById('inst-retired-filter');
      if (instRetiredToggle) instRetiredToggle.onchange = (e) => Views.setInstrumentFilter({ showRetired: e.target.checked });
    }

    // Week view's hour grid otherwise opens scrolled to 00:00 — sensible for no one, since the
    // working day starts hours later. Scroll to 07:00, or earlier still if the week's first
    // booking starts before that, reading the block positions the view already rendered rather
    // than re-querying the database for the same thing.
    if (name === 'calendar') {
      const scrollEl = document.querySelector('.cal-week-scroll');
      if (scrollEl) {
        const hourPx = Views.calLayout.HOUR_PX;
        let earliestTop = Infinity;
        scrollEl.querySelectorAll('.ev[style*="top:"]').forEach((ev) => {
          const m = /top:\s*(-?[\d.]+)px/.exec(ev.getAttribute('style') || '');
          if (m) earliestTop = Math.min(earliestTop, parseFloat(m[1]));
        });
        const defaultTop = 7 * hourPx;
        const target = Math.max(0, Math.min(defaultTop, isFinite(earliestTop) ? earliestTop : defaultTop));
        scrollEl.scrollTop = target;
      }
      // Resource Timeline: a chip's box can be too narrow for its full "emoji + time + name" label
      // (a short booking is only a few percent of a day column wide) — Views.calEvChipHtml renders
      // all three label tiers (full / compact-time / icon-only) into every such chip, CSS shows
      // only the "full" tier by default, and this measures (never estimates) which tier actually
      // fits the chip's real, unwidened box, falling through compact -> icon-only as needed. Runs
      // synchronously right after the DOM is inserted, so nothing visibly flashes the overflowing
      // state first. The chip still expands to show its full label on :hover/:focus-visible (CSS),
      // so a narrow chip is never permanently illegible, just compact until pointed at.
      document.querySelectorAll('.cal-tl-daycell .ev').forEach((el) => {
        el.classList.remove('lbl-compact', 'lbl-icon');
        if (el.scrollWidth <= el.clientWidth + 0.5) return; // full label already fits
        el.classList.add('lbl-compact');
        if (el.scrollWidth <= el.clientWidth + 0.5) return; // compact "time" label fits
        el.classList.add('lbl-icon');
      });
    }

    if (name === 'reports') {
      // Debounced ~250ms: recomputing all nine Reports cards is real work at facility scale (see
      // js/reports.js's facts-bundle comment), and re-rendering the whole screen on every
      // keystroke while a date is still being typed is both wasted work and a distraction — the
      // field the user is typing into gets rebuilt out from under them mid-edit. Waiting for a
      // short pause after the last keystroke (or a blur, which fires 'change' immediately below)
      // means a full retype settles once, not once per digit, and nothing flashes while typing.
      let repRangeTimer = null;
      const scheduleRangeChange = (patch) => {
        clearTimeout(repRangeTimer);
        repRangeTimer = setTimeout(() => Reports.setRange(patch), 250);
      };
      const fromInput = document.getElementById('rep-from');
      if (fromInput) {
        fromInput.oninput = (e) => scheduleRangeChange({ from: e.target.value });
        fromInput.onchange = (e) => { clearTimeout(repRangeTimer); Reports.setRange({ from: e.target.value }); };
      }
      const toInput = document.getElementById('rep-to');
      if (toInput) {
        toInput.oninput = (e) => scheduleRangeChange({ to: e.target.value });
        toInput.onchange = (e) => { clearTimeout(repRangeTimer); Reports.setRange({ to: e.target.value }); };
      }
    }

    if (focusRestore) {
      const el = document.getElementById(focusRestore.id);
      if (el) {
        el.focus();
        if (typeof el.setSelectionRange === 'function' && focusRestore.selStart != null) {
          try { el.setSelectionRange(focusRestore.selStart, focusRestore.selEnd); } catch (_) { /* not a text-selectable input */ }
        }
      }
    }
  }

  function refresh() { renderView(); refreshTodayAgenda(); }

  /* ---------------- Startup Welcome Modal ---------------- */
  // afterChoice (optional): runs once the user has made a choice here (or dismissed this modal),
  // so the boot flow can show the first-run device notice AFTER the welcome screen rather than
  // stacked in front of it. Only passed during boot — the Settings "Open Welcome Screen" reuse
  // passes nothing.
  function openStartupModal(afterChoice) {
    let afterChoiceRan = false;
    const runAfterChoice = async () => {
      if (afterChoiceRan) return;
      afterChoiceRan = true;
      if (afterChoice) await afterChoice();
    };
    const isChecked = UI.storage.getItem('crm-hide-startup-modal') === '1';
    // Starting fresh deletes what is already stored, which is Admin Mode's to do; on an empty
    // database there is nothing to delete, so it stays open.
    const startFreshLocked = hasAnythingToClear() && !isAdminMode();

    UI.openModal(`
      <div class="startup-modal-inner">
        <div class="startup-modal-header">
          <div class="startup-brand-icon">${ic('cpu')}</div>
          <div class="startup-modal-title">Welcome to Core Facility Tracker</div>
          <div class="startup-modal-sub">Choose how you’d like to get started with your research project workspace.</div>
        </div>

        <div class="startup-cards-grid">
          <!-- Option 1: Demo Sandbox — a real link (not window.open) to ?demo=1, so a popup
               blocker never eats it. It opens in its own tab against its own separate storage,
               so nothing it does can touch this browser's real facility records; see
               finishBoot()'s demo-mode branch and showDemoBanner() for the rest of the sandbox
               story. The "never show again" checkbox has no submit step to hang a save off of,
               so its state is saved by the click listener below — which also has to close this
               dialog by hand, since target="_blank" means the browser never navigates this tab
               away from it. -->
          <div class="startup-card startup-card-featured">
            <div class="startup-card-badge"><span class="badge primary">${ic('sparkles')} Explore Sample Data</span></div>
            <div class="startup-card-icon">${ic('compass')}</div>
            <div class="startup-card-title">Demo Sandbox &amp; Walkthrough</div>
            <div class="startup-card-body">
              Opens a separate practice copy of the app — with realistic facility imaging projects (Multiphoton, STED, Lightsheet), instruments, PIs, milestones, and booking notes, plus an interactive guided tour — in its own browser tab. It cannot affect your real records.
            </div>
            <a class="btn btn-tour startup-card-btn" id="startup-demo-anchor" href="?demo=1" target="_blank" rel="noopener noreferrer">
              ${ic('play')} Open Demo Sandbox
            </a>
          </div>

          <!-- Option 2: Start Fresh. The data-act lives on the BUTTON below, not on this card:
               the demo card opposite activates only from its own anchor, and a whole-card hit
               target on the destructive option while the safe one needs a precise click is the
               wrong way round for a stray click to land. -->
          <div class="startup-card">
            <div class="startup-card-badge"><span class="badge neutral">${ic('rocket')} Clean Slate</span></div>
            <div class="startup-card-icon">${ic('file-plus')}</div>
            <div class="startup-card-title">Start Fresh (Empty Workspace)</div>
            <div class="startup-card-body">
              Begin immediately with a clean, empty workspace ready for your own facility's projects, microscope equipment, and researcher registry. Best if you already know the app.
            </div>
            <div class="startup-card-body" id="startup-admin-note">
              To add your first people and instruments, turn on Admin Mode with the switch in the top bar. Without it, only bookings and the work inside existing projects can be changed.
            </div>
            <button class="btn btn-secondary startup-card-btn" data-act="startup-fresh"${startFreshLocked ? ' disabled title="Turn on Admin Mode (the switch in the top bar) to clear the data already in this browser."' : ''}>
              ${ic('check')} Start with Clean Database
            </button>
          </div>
        </div>

        <div class="startup-modal-footer">
          <label class="startup-checkbox-label">
            <input type="checkbox" id="startup-never-show" ${isChecked ? 'checked' : ''} />
            <span>Never show this welcome screen again on startup</span>
          </label>
        </div>
      </div>
    `, (m, modalDim) => {
      const neverShowCheck = modalDim.querySelector('#startup-never-show');

      const savePref = () => {
        if (neverShowCheck && neverShowCheck.checked) {
          UI.storage.setItem('crm-hide-startup-modal', '1');
        } else {
          UI.storage.setItem('crm-hide-startup-modal', '0');
        }
      };

      const handleFresh = () => {
        const proceed = async () => {
          // Admin Mode is read again here, after any confirmation: it may have been switched off meanwhile.
          if (hasAnythingToClear() && !requireAdmin('clear the data already in this browser')) return;
          savePref();
          // Item 4 (second review): clearAllData() now propagates an upload-deletion failure
          // instead of swallowing it — a facility that hit that failure used to see "All facility
          // data cleared" while old attachments were still sitting in IndexedDB. Report it instead.
          try {
            if (!(await clearAllDataHere())) return;
          } catch (e) {
            console.error('clearAllData failed', e);
            UI.toast('Could not fully clear the database: ' + e.message, 'error');
            return;
          }
          UI.closeDim(modalDim);
          route('dashboard');
          UI.toast('All facility data cleared.');
          await runAfterChoice();
        };
        if (hasAnythingToClear()) {
          if (!requireAdmin('clear the data already in this browser')) return;
          UI.confirmModal('Start Fresh?', 'This will permanently delete all existing projects, people, instruments, milestones, and bookings currently stored in this browser. This cannot be undone.' + syncClearSentence(), { danger: true, confirmText: 'Delete Everything' }).then((ok) => {
            if (ok) proceed();
          });
        } else {
          proceed();
        }
      };

      /* The demo card is a genuine <a> opening a new tab, not a dispatched action, so this
         listener has to do everything the old handleDemo() did apart from the seeding — which
         now happens in the sandbox tab itself.
         Note the href carries target="_blank": the browser does NOT navigate this tab away, so
         without closing the dialog here the user comes back from the sandbox to find the welcome
         screen still sitting in front of the app. runAfterChoice() matters for the same reason —
         it shows the first-run per-device notice, and every other path out of this dialog
         (Start Fresh, and dismissing it by clicking outside) already triggers it. Nothing calls
         preventDefault, so the new tab still opens. */
      const demoAnchor = modalDim.querySelector('#startup-demo-anchor');
      if (demoAnchor) demoAnchor.addEventListener('click', () => {
        savePref();
        UI.closeDim(modalDim);
        route('dashboard');
        runAfterChoice();
      });
      modalDim.querySelectorAll('[data-act="startup-fresh"]').forEach(el => {
        el.onclick = (e) => { e.stopPropagation(); handleFresh(); };
      });
    }, () => { runAfterChoice(); }); // dismissing the welcome modal (outside click) still shows the notice
  }

  // Every persisted data table, not just the three "top-level" ones — a database holding only
  // bookings, milestones, grants, service entries, research outputs or attached files (e.g. all
  // projects/people/instruments were themselves deleted, or a very targeted import) is not empty:
  // it still has history worth a pre-restore safety backup and a real auto-backup, both of which
  // this function gates. Missing that meant such a database silently skipped both.
  function hasAnyData() {
    const r = DB.row(`SELECT
      (SELECT COUNT(*) FROM projects) + (SELECT COUNT(*) FROM people) + (SELECT COUNT(*) FROM instruments) +
      (SELECT COUNT(*) FROM meetings) + (SELECT COUNT(*) FROM milestones) + (SELECT COUNT(*) FROM grants) +
      (SELECT COUNT(*) FROM service_entries) + (SELECT COUNT(*) FROM project_outputs) + (SELECT COUNT(*) FROM files)
      as c`);
    return !!(r && r.c);
  }

  // Everything DB.clearAllData removes, not only the tables hasAnyData() weighs: a database that
  // hasAnyData() calls empty can still hold change history, tier rates, custom fields, training
  // records or links, and clearing it is Admin Mode's to do (owner's ruling A1). The tables are this
  // fixed list, the same as clearAllData's own.
  const CLEARABLE_TABLES = ['projects', 'people', 'instruments', 'meetings', 'milestones', 'grants', 'service_entries',
    'project_outputs', 'files', 'kv', 'person_instrument_training', 'instrument_tier_rates', 'change_log',
    'project_people', 'project_instruments', 'instrument_staff', 'milestone_owners', 'milestone_instruments',
    'meeting_people', 'meeting_instruments', 'meeting_staff', 'grant_users'];
  function hasAnythingToClear() {
    if (hasAnyData()) return true;
    const r = DB.row('SELECT ' + CLEARABLE_TABLES.map((t) => '(SELECT COUNT(*) FROM ' + t + ')').join(' + ') + ' AS c');
    return !!(r && r.c);
  }

  /* ---------------- Automatic Backup ---------------- */
  const AUTO_BACKUP_INTERVAL_MS = 24 * 60 * 60 * 1000;

  function isAutoBackupEnabled() { return UI.storage.getItem('auto-backup-enabled') !== '0'; }
  function supportsSilentBackupFolder() { return typeof window.showDirectoryPicker === 'function'; }

  async function refreshAutoBackupFolderStatus() {
    autoBackupFolderStatus.supported = supportsSilentBackupFolder();
    autoBackupFolderStatus.name = null;
    autoBackupFolderStatus.granted = false;
    if (!autoBackupFolderStatus.supported) return;
    try {
      const stored = await DB.getAutoBackupDirHandle();
      if (!stored || !stored.dirHandle) return;
      autoBackupFolderStatus.name = stored.parentName ? `${stored.parentName}/backups` : stored.dirHandle.name;
      autoBackupFolderStatus.granted = (await stored.dirHandle.queryPermission({ mode: 'readwrite' })) === 'granted';
    } catch (_) { /* leave as not-configured */ }
  }

  async function regrantAutoBackupFolder() {
    try {
      const stored = await DB.getAutoBackupDirHandle();
      if (!stored || !stored.dirHandle) { UI.toast('No backup folder configured', 'error'); return; }
      const perm = await stored.dirHandle.requestPermission({ mode: 'readwrite' });
      if (perm !== 'granted') { UI.toast('Permission was not granted', 'error'); return; }
      await refreshAutoBackupFolderStatus();
      UI.toast('Silent backup folder re-enabled');
      refresh();
    } catch (e) {
      UI.toast('Could not re-enable: ' + e.message, 'error');
    }
  }

  // Writes into the previously-granted "backups" subfolder with no dialog. Returns false
  // (never throws) if no folder is configured, permission has lapsed, or the write fails for
  // any reason — callers should fall back to a normal download in that case. `contents` may be
  // a string (the JSON backup) or a Blob (the XLSX export) — writable.write() accepts either.
  async function tryWriteSilentBackup(filename, contents) {
    if (!supportsSilentBackupFolder()) return false;
    try {
      const stored = await DB.getAutoBackupDirHandle();
      if (!stored || !stored.dirHandle) return false;
      const perm = await stored.dirHandle.queryPermission({ mode: 'readwrite' });
      if (perm !== 'granted') return false; // re-granting requires a user gesture; don't prompt silently
      const fileHandle = await stored.dirHandle.getFileHandle(filename, { create: true });
      const writable = await fileHandle.createWritable();
      await writable.write(contents);
      await writable.close();
      return true;
    } catch (e) {
      console.error('silent auto-backup write failed', e);
      return false;
    }
  }

  async function chooseAutoBackupFolder() {
    if (!supportsSilentBackupFolder()) {
      UI.toast('Your browser doesn’t support silent folder backups', 'error');
      return;
    }
    try {
      // The user picks the app's own folder (or any folder); we create/reuse a "backups"
      // subfolder inside it and store a handle to THAT, so writes never touch other files there.
      const parentHandle = await window.showDirectoryPicker({ id: 'core-facility-auto-backup', mode: 'readwrite' });
      const perm = await parentHandle.requestPermission({ mode: 'readwrite' });
      if (perm !== 'granted') { UI.toast('Folder permission was not granted', 'error'); return; }
      const backupsHandle = await parentHandle.getDirectoryHandle('backups', { create: true });
      await DB.saveAutoBackupDirHandle({ dirHandle: backupsHandle, parentName: parentHandle.name });
      await refreshAutoBackupFolderStatus();
      UI.toast(`Silent automatic backups enabled to "${parentHandle.name}/backups"`);
      refresh();
    } catch (e) {
      if (e && e.name !== 'AbortError') UI.toast('Could not set up the backup folder: ' + e.message, 'error');
    }
  }

  async function disableAutoBackupFolder() {
    await DB.clearAutoBackupDirHandle();
    await refreshAutoBackupFolderStatus();
    UI.toast('Silent backup folder disabled — automatic backups will download instead');
    refresh();
  }

  // `kind` selects the filename/toast wording and whether the silent-folder path applies:
  //   'manual'      — user-initiated "Export Backup" in Settings
  //   'auto'        — the periodic background backup (silent-folder-eligible)
  //   'pre-restore' — the safety copy taken automatically just before a restore overwrites the DB
  //   'pre-sync'    — the backup taken before "Use the Other Device's Data" replaces this device's data
  //                   (silent-folder-eligible, and no toast: the confirmation that follows says what happened)
  // Resolves to { filename, folder }: `folder` is the name of the backup folder when the file was WRITTEN
  // there (the browser's folder access says the write finished, so that is verified), null when it was handed
  // to the browser as a download (a page cannot learn whether the browser saved it).
  async function performBackupDownload(kind) {
    const data = await DB.buildBackup();
    const json = JSON.stringify(data);
    const namePart = kind === 'auto' ? 'autobackup' : kind === 'pre-restore' ? 'pre-restore-backup' : kind === 'pre-sync' ? 'pre-sync-backup' : 'backup';
    // UI.ymd, not toISOString().slice(0,10) — see CLAUDE.md's "Dates are local calendar days".
    // This one is not cosmetic: the silent auto-backup writes
    // `core-facility-autobackup-<dateStamp>.json` into the user's chosen folder, so a stamp that
    // reports the PREVIOUS day (which is what UTC conversion does at a UTC+ offset either side of
    // local midnight) overwrites the file holding that day's backup instead of writing a new one.
    const dateStamp = UI.ymd(new Date());
    const filename = `core-facility-${namePart}-${dateStamp}.json`;

    if (kind === 'auto') {
      const wroteSilently = await tryWriteSilentBackup(filename, json);
      if (wroteSilently) {
        // The JSON backup landed silently — also drop a companion XLSX export into the same
        // folder. This is purely additive: if it fails for any reason (library not loaded, no
        // projects yet, write error) we still return here and never fall through to an
        // unprompted browser download — only the JSON backup is load-bearing.
        try {
          const built = Exports && Exports.buildAllXlsxBlob ? Exports.buildAllXlsxBlob() : null;
          if (built) await tryWriteSilentBackup(`core-facility-export-${dateStamp}.xlsx`, built.blob);
        } catch (e) { console.error('silent auto XLSX export failed', e); }
        // Stamped only once the backup this call promised is actually written — see below for
        // why the fallback branch stamps at its own equivalent point instead of up here.
        UI.storage.setItem('last-auto-backup-at', new Date().toISOString());
        UI.toast('Automatic backup saved silently');
        return { filename, folder: autoBackupFolderStatus.name || 'backups' };
      }
    }
    // The backup before a sync replace goes to the backup folder too, when one is set up and still allowed: a
    // write there is known to have finished, which a download is not.
    if (kind === 'pre-sync' && await tryWriteSilentBackup(filename, json)) {
      await refreshAutoBackupFolderStatus();
      return { filename, folder: autoBackupFolderStatus.name || 'backups' };
    }

    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
    // Report §4 durability item 8: this used to be stamped BEFORE the silent-write attempt even
    // resolved, so a failed/aborted silent write (or anything throwing between there and here)
    // still marked today's automatic backup as done. There is no completion event for a
    // synthesized <a download> click to await, so "the download was triggered" (right here,
    // after buildBackup/tryWriteSilentBackup have already succeeded and the anchor has been
    // clicked) is the closest this code can get to "the backup actually happened" — closer than
    // stamping it up front before any of that had run.
    if (kind === 'auto') UI.storage.setItem('last-auto-backup-at', new Date().toISOString());
    if (kind !== 'pre-sync') {
      UI.toast(kind === 'auto' ? 'Automatic backup downloaded (set a silent backup folder in Settings to skip the download prompt)'
        : kind === 'pre-restore' ? 'Safety copy of current data downloaded before restoring'
        : 'Complete backup exported');
    }
    return { filename, folder: null };
  }

  function maybeAutoBackup() {
    // Belt-and-braces: finishBoot() already never calls this in demo mode, but guard here too
    // so any future caller can't accidentally have a demo-sandbox write silently clobber the
    // real device's daily backup file (performBackupDownload names files identically in both
    // modes — see the comment in finishBoot).
    if (window.IS_DEMO) return;
    if (!isAutoBackupEnabled()) return;
    if (!hasAnyData()) return;
    const last = UI.storage.getItem('last-auto-backup-at');
    const lastTime = last ? new Date(last).getTime() : 0;
    if (Date.now() - lastTime < AUTO_BACKUP_INTERVAL_MS) return;
    performBackupDownload('auto').catch((e) => console.error('auto-backup failed', e));
  }

  async function requestPersistentStorage() {
    try {
      if (navigator.storage && navigator.storage.persist) {
        const already = await navigator.storage.persisted();
        if (!already) await navigator.storage.persist();
      }
    } catch (_) { /* best-effort only */ }
  }

  /* ---------------- Boot ---------------- */
  // Storage-blocked / boot-failure guidance is OS-tailored text only; the decision to show
  // it is always feature-detection-based (DB.boot()'s persistence probe or a thrown error),
  // since file:// and locked-down browsers can occur on any OS, not just mobile.
  function storageGuidanceFor(os) {
    const fromFile = location.protocol === 'file:';
    switch (os) {
      case 'android':
        return {
          headline: 'This browser is blocking permanent saving for the app in its current location.',
          steps: [
            fromFile
              ? 'Opening the file directly (by tapping it in a file manager) is the most common cause on Android — saving needs a real web address.'
              : 'Your browser has storage disabled or restricted for this page.',
            'Open the hosted version of this app instead (ask whoever set it up for the link) using Chrome, then use the browser menu → <strong>Add to Home screen</strong> for an app-like icon that saves normally.'
          ]
        };
      case 'ios':
        return {
          headline: 'This browser is blocking permanent saving for the app in its current location.',
          steps: [
            fromFile
              ? 'Opening the file directly is the most common cause on iPad/iPhone — Safari needs a real web address to allow saving.'
              : 'Safari has storage disabled or restricted for this page (this can happen in some in-app browsers, e.g. opened from Mail or Notes).',
            'Open the hosted version of this app in <strong>Safari</strong> (ask whoever set it up for the link), then use Share → <strong>Add to Home Screen</strong> for an app-like icon that saves normally.'
          ]
        };
      case 'windows':
        return {
          headline: 'This browser is blocking permanent saving for the app in its current location.',
          steps: [
            fromFile
              ? 'Opening index.html directly by double-clicking it can trigger this in some browsers/security settings.'
              : 'Your browser has storage disabled or restricted for this page.',
            'Run the included local server (see the <a href="https://daniel-waiger.github.io/Core-Facility-CRM/docs/manual/" target="_blank" rel="noopener noreferrer">user manual</a>) or open the hosted version of this app, then reload.'
          ]
        };
      default:
        return {
          headline: 'This browser is blocking permanent saving for the app in its current location.',
          steps: [
            fromFile ? 'Opening the file directly (file://) is the most common cause.' : 'Your browser has storage disabled or restricted for this page.',
            'Open the hosted version of this app (or run a local server — see the <a href="https://daniel-waiger.github.io/Core-Facility-CRM/docs/manual/" target="_blank" rel="noopener noreferrer">user manual</a>), then reload.'
          ]
        };
    }
  }

  function renderStorageUnavailableScreen() {
    const guidance = storageGuidanceFor(UI.detectOS());
    document.getElementById('app').innerHTML = `
      <div class="boot-screen">
        <div class="boot-card">
          <div class="boot-icon">${ic('cpu')}</div>
          <h1>Storage unavailable</h1>
          <p>${guidance.headline}</p>
          <ol class="boot-steps">${guidance.steps.map((s) => `<li>${s}</li>`).join('')}</ol>
          <p class="boot-note">Note: your data always stays on <strong>this one device/browser</strong> — it never syncs between devices or people, even once saving works. See the <a href="https://daniel-waiger.github.io/Core-Facility-CRM/docs/manual/" target="_blank" rel="noopener noreferrer">user manual</a> for how to move data between devices.</p>
          <div class="boot-actions">
            <button class="btn btn-secondary" id="boot-continue">Continue Anyway (Temporary Session)</button>
          </div>
          <p class="boot-fine">If you continue, anything you enter will be lost when you close this tab unless you export a backup first (Settings → Export Backup, once the app loads).</p>
        </div>
      </div>`;
    document.getElementById('boot-continue').onclick = () => {
      finishBoot({ persistent: false }).catch(renderBootError);
    };
  }

  function renderBootError(err) {
    console.error('Boot failed:', err);
    const el = document.getElementById('app');
    if (!el) return;
    const detail = esc(String((err && err.stack) || err));
    el.innerHTML = `
      <div class="boot-screen">
        <div class="boot-card boot-card-error">
          <div class="boot-icon">${ic('alert')}</div>
          <h1>Something went wrong while starting up</h1>
          <p>The app hit an unexpected error and couldn't load. Reloading usually fixes a one-off glitch.</p>
          <pre class="boot-error-detail">${detail}</pre>
          <div class="boot-actions">
            <button class="btn btn-primary" id="boot-reload">Reload</button>
          </div>
        </div>
      </div>`;
    const reloadBtn = document.getElementById('boot-reload');
    if (reloadBtn) reloadBtn.onclick = () => location.reload();
  }

  // H2: persistent (no dismiss — it isn't safe to let it be forgotten) banner shown for the life
  // of a tab the multi-tab guard has put in read-only mode. Reuses the temp-session-banner styling
  // (css/app.css), same reasoning as showDemoBanner below.
  function showReadOnlyTabBanner() {
    if (document.getElementById('readonly-tab-banner')) return;
    const bar = document.createElement('div');
    bar.id = 'readonly-tab-banner';
    bar.className = 'temp-session-banner';
    bar.innerHTML = `
      <span class="temp-session-banner-ic">${ic('alert')}</span>
      <span>This tab is read-only because the database is open in another tab. Changes here will not be saved — close the other tab, or make your changes there instead.</span>`;
    document.body.prepend(bar);
  }
  function hideReadOnlyTabBanner() {
    const bar = document.getElementById('readonly-tab-banner');
    if (bar) bar.remove();
  }

  function showTemporarySessionBanner() {
    if (document.getElementById('temp-session-banner')) return;
    const bar = document.createElement('div');
    bar.id = 'temp-session-banner';
    bar.className = 'temp-session-banner';
    bar.innerHTML = `
      <span class="temp-session-banner-ic">${ic('alert')}</span>
      <span>Temporary session — changes here won't be saved on this device. Export a backup before closing this tab.</span>
      <button class="temp-session-banner-close" aria-label="Dismiss" type="button">${ic('x')}</button>`;
    document.body.prepend(bar);
    bar.querySelector('.temp-session-banner-close').onclick = () => bar.remove();
  }

  /* Open a URL in a new tab by synthesising a click on a real <a>, rather than window.open.
     Two reasons, both about the demo sandbox:
       - A genuine anchor activation is treated as a user navigation, so a popup blocker does not
         eat it the way it can eat window.open. Same reason the welcome screen's demo card is a
         real <a> rather than a dispatched action.
       - rel="noopener" is kept, and it matters here beyond the usual advice: ?demo=1 is
         SAME-ORIGIN, so without it the sandbox tab would receive a live `window.opener` handle
         to a real-data tab and could reach straight into `opener.DB`. The sandbox's whole promise
         is that it cannot touch real records, so that handle must not exist. This is also why
         detecting a blocked popup via window.open's return value is not an option — with
         noopener it returns null unconditionally, so the check cannot tell blocked from fine.
     Mirrors the existing anchor-click idiom in exports.js's blobDownload. */
  function openInNewTab(url) {
    const a = document.createElement('a');
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  // Persistent (no dismiss) banner shown for the life of a demo (?demo=1) tab. Reuses the
  // temp-session-banner styling (css/app.css) rather than adding new CSS — `demo-session-banner`
  // is a sibling class purely so this banner can be told apart from a temporary-session one if
  // ever both need distinguishing, not because it needs different rules.
  function showDemoBanner() {
    if (document.getElementById('demo-session-banner')) return;
    const bar = document.createElement('div');
    bar.id = 'demo-session-banner';
    bar.className = 'temp-session-banner demo-session-banner';
    bar.innerHTML = `
      <span class="temp-session-banner-ic">${ic('sparkles')}</span>
      <span>Demo sandbox — practice data in its own separate storage. Nothing you do here touches your real facility records. Admin Mode starts off here too: turn it on with the switch in the top bar to try adding people, instruments and projects.</span>
      <button class="btn btn-secondary btn-sm" type="button" id="demo-banner-why">Why a separate tab?</button>
      <button class="btn btn-secondary btn-sm" type="button" data-act="reset-demo-sandbox">Reset Sandbox</button>`;
    document.body.prepend(bar);
    paintAdminMode();

    // "Reset Sandbox" is wired through the normal data-act dispatcher (see handleAct's
    // 'reset-demo-sandbox' case) rather than a one-off handler here, so the confirm-and-reseed
    // logic lives in exactly one place.
    bar.querySelector('#demo-banner-why').onclick = () => {
      UI.openModal(`
        <div class="head"><span class="modal-title">${ic('compass')} Why a separate tab?</span></div>
        <div class="body"><div class="stack">
          <p>The app keeps each facility's records in one place inside this browser, and a browser tab can only hold one at a time.</p>
          <p>So the only way to let you try things out — add a project, cancel a booking, delete a person — without any risk to your real records is to give the practice data its own place to live, in its own tab.</p>
          <p><strong>Close this tab when you're done</strong> — your real records are still open in the tab you came from, exactly as you left them. Anything you change in here is kept, so you can come back to your practice data later; use <strong>Reset Sandbox</strong> if you'd rather start the walkthrough over from scratch.</p>
        </div></div>
        <div class="foot"><button class="btn btn-primary" data-act="close">Got It</button></div>`);
    };
  }

  // Up-front notice with two INDEPENDENT parts (per user request):
  //   1. The per-device data explanation — dismissible for good via "Don't show this again"
  //      (flag: crm-seen-device-notice).
  //   2. The optional silent backup-folder setup — kept in front of the user on every first
  //      boot of a session until they either actually pick a folder OR explicitly decline
  //      (flag: crm-declined-backup-folder). Merely dismissing the info text does NOT hide it.
  // The folder picker needs a real user click, so it can't be auto-triggered — hence the CTA.
  function shouldShowDeviceNotice() {
    const infoNeeded = UI.storage.getItem('crm-seen-device-notice') !== '1';
    const folderNeeded = autoBackupFolderStatus.supported
      && !autoBackupFolderStatus.name
      && UI.storage.getItem('crm-declined-backup-folder') !== '1';
    return { infoNeeded, folderNeeded, show: infoNeeded || folderNeeded };
  }

  function showDeviceNotice(parts) {
    const { infoNeeded, folderNeeded } = parts;
    return new Promise((resolve) => {
      const infoHtml = infoNeeded ? `
          <p>Your data is stored <strong>only in this browser, on this device</strong>, unless you set up the optional <strong>Device Sync</strong> in Settings, which keeps one person's own devices in step. It is never shared between people automatically.</p>
          <p>To move data to another device without Device Sync, or to share a snapshot with a colleague, use <strong>Settings → Export Backup</strong>, then <strong>Restore from Backup</strong> on the other device.</p>
          <p>You can put an exported backup <em>file</em> in a cloud-synced folder (Google Drive, Dropbox, etc.) as a manual convenience — but that is a snapshot, not live sync: it's only as current as your last export, and editing on two devices before re-importing means whichever backup you import last overwrites the other device's changes.</p>` : '';
      const folderHtml = folderNeeded ? `
          <div class="card" id="device-notice-folder-card" style="background:var(--surface-2);border-style:dashed;padding:12px">
            <div style="font-weight:600;font-size:12.5px;margin-bottom:4px">${ic('folder')} Optional: silent automatic backups on this device</div>
            <div class="faint small" style="margin-bottom:8px">Pick a folder once and a dated backup writes there automatically roughly every 24 hours — no download prompts. (Also available anytime later in Settings.)</div>
            <div class="row" style="gap:8px;flex-wrap:wrap">
              <button type="button" class="btn btn-secondary btn-sm" id="device-notice-choose-folder">${ic('folder')} Choose Backup Folder</button>
              <button type="button" class="btn btn-ghost btn-sm" id="device-notice-decline-folder">Don't Ask Again</button>
            </div>
          </div>` : '';

      UI.openModal(`
        <div class="head"><span class="modal-title">${ic('cpu')} ${infoNeeded ? 'Before You Start' : 'Set up automatic backups?'}</span></div>
        <div class="body"><div class="stack">
          ${infoHtml}
          ${folderHtml}
        </div></div>
        <div class="foot">
          ${infoNeeded ? `
          <label class="startup-checkbox-label" style="margin-right:auto">
            <input type="checkbox" id="device-notice-dont-show" />
            <span>Don't show this again</span>
          </label>` : '<span style="margin-right:auto"></span>'}
          <button class="btn btn-primary" id="device-notice-ok">${folderNeeded && !infoNeeded ? 'Not now' : 'Got it'}</button>
        </div>`, (m, dim) => {
        if (folderNeeded) {
          const folderBtn = m.querySelector('#device-notice-choose-folder');
          const declineBtn = m.querySelector('#device-notice-decline-folder');
          const folderCard = m.querySelector('#device-notice-folder-card');
          if (folderBtn) {
            folderBtn.onclick = async () => {
              await chooseAutoBackupFolder();
              // Picking a folder satisfies the CTA permanently (status.name is now set), so it
              // won't reappear. Reflect success inline instead of closing abruptly.
              if (folderCard && autoBackupFolderStatus.name && autoBackupFolderStatus.granted) {
                folderCard.innerHTML = `<div style="font-weight:600;font-size:12.5px">${ic('check')} Silent backups enabled to "${esc(autoBackupFolderStatus.name)}"</div>`;
              }
            };
          }
          if (declineBtn) {
            declineBtn.onclick = () => {
              UI.storage.setItem('crm-declined-backup-folder', '1');
              if (folderCard) folderCard.innerHTML = `<div class="faint small">No problem — you can set this up later in Settings.</div>`;
            };
          }
        }
        m.querySelector('#device-notice-ok').onclick = () => {
          const check = m.querySelector('#device-notice-dont-show');
          if (check && check.checked) UI.storage.setItem('crm-seen-device-notice', '1');
          UI.closeDim(dim);
          resolve();
        };
      }, () => resolve()); // tapping outside (easy on a touch screen) still has to unblock boot
    });
  }

  async function boot() {
    let status;
    try {
      status = await DB.boot();
    } catch (err) {
      renderBootError(err);
      return;
    }

    UI.initTheme();

    if (!status.persistent) {
      renderStorageUnavailableScreen();
      return;
    }

    await finishBoot(status);
  }

  async function finishBoot(status) {
    // A demo tab opens a DIFFERENT database from the real one (see IDB_NAME in db.js), so its
    // sandbox starts out genuinely empty — nothing has ever written to it. Fill it before the
    // first render, or the sandbox opens blank and there is nothing to practise on.
    //
    // seedSampleData() is idempotent: it returns early when the sandbox already holds rows, so
    // reopening or reloading the demo tab keeps whatever the user was in the middle of rather
    // than resetting their practice work under them. That is also why "was it empty?" has to be
    // asked BEFORE the call — it is the only way to tell a first open from a return visit, and
    // the tour should only take over the screen on a first open.
    const demoFirstOpen = window.IS_DEMO && !hasAnyData();
    if (window.IS_DEMO) await DB.seedSampleData();

    // Device sync: fetch what another device sent before the first screen is drawn (at most 3 seconds), so a tablet opens on current
    // data. Nothing waits when sync is not available here or not turned on.
    await startDeviceSync({ atBoot: true });

    renderShell();
    wireGlobal();
    initRouting();
    wireDeviceSync();
    startAssistantBridge();
    watchDemoDay();

    if (!status.persistent) showTemporarySessionBanner();

    // Demo mode runs against its own separate database (see db.js), seeded just above, so none
    // of the real-device bookkeeping below applies — and some of it is actively unsafe
    // to run here:
    //   - requestPersistentStorage() / refreshAutoBackupFolderStatus() would probe/read the
    //     REAL browsing context's persistence + backup-folder handle from inside a demo tab,
    //     which has nothing to do with the sandbox the user is looking at.
    //   - maybeAutoBackup() (and its hourly interval) is the sharp edge: demo mode always has
    //     data, so it would fire on open whenever 'last-auto-backup-at' is stale, and
    //     performBackupDownload() names its files identically in both modes
    //     ('core-facility-autobackup-<date>.json' / 'core-facility-export-<date>.xlsx') — so a
    //     demo-triggered write could silently overwrite the day's REAL backup in the user's
    //     chosen folder, or pop an unexpected download prompt. Skipping it here is belt-and-
    //     braces; maybeAutoBackup() itself also early-returns in demo mode (see below) so it's
    //     harmless even if some future path calls it directly.
    //   - The device notice and startup welcome screen are onboarding for a real, empty
    //     workspace; a demo tab already has a guided tour to introduce it (see startTour()).
    if (!window.IS_DEMO) {
      requestPersistentStorage();
      await refreshAutoBackupFolderStatus();
      maybeAutoBackup();
      setInterval(maybeAutoBackup, 60 * 60 * 1000);

      const noticeParts = shouldShowDeviceNotice();
      const showNotice = () => (noticeParts.show ? showDeviceNotice(noticeParts) : Promise.resolve());

      const hideStartup = UI.storage.getItem('crm-hide-startup-modal') === '1';
      if (!hideStartup) {
        openStartupModal(showNotice); // notice pops after the welcome modal, not before it
      } else {
        await showNotice();
      }
    } else {
      showDemoBanner();
      // The welcome screen's old "Load Demo & Start Tour" card did both things at once. Now that
      // the demo lives in its own tab, opening that tab IS the "load demo" half, so the tour
      // still needs to follow it — but only the first time, since a returning practice session
      // does not want the tour seizing the screen again.
      if (demoFirstOpen) startTour();
    }
  }

  /* ---------------- Global Event Delegation ---------------- */
  /* The demo sandbox moves its dates to today when it opens (DB.shiftDemoDates). A tab left open past midnight would otherwise keep
     yesterday as its day, and what a person adds the next morning would later be moved once more than it should. So, in the demo only,
     the day is checked again when the tab comes back into view and once a minute, and the dates are moved as soon as the day changes.
     Never while a dialog is open: an Edit dialog holds the dates it showed and would send them back one day off; the next check after
     it closes does it. */
  function watchDemoDay() {
    if (!window.IS_DEMO) return;
    const check = () => {
      if (document.hidden || UI.topModal()) return;
      try { if (DB.shiftDemoDates()) refresh(); } catch (e) { console.error('Could not bring the demo dates up to date', e); }
    };
    document.addEventListener('visibilitychange', check);
    window.addEventListener('focus', check);
    setInterval(check, 60 * 1000);
  }

  function wireGlobal() {
    // Keyboard parity for non-native data-act controls (e.g. the calendar hour slots, which are
    // divs with role="button" tabindex="0"): Enter/Space activates them by re-dispatching a click
    // into the delegated handler below. Native buttons/links fire click on Enter themselves and
    // are skipped so they don't activate twice.
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const el = e.target.closest('[role="button"][data-act]');
      if (!el || el.matches('button, a, input, select, textarea')) return;
      e.preventDefault();
      el.click();
    });
    document.addEventListener('click', (e) => {
      // A copy from another device is being swapped in, or this device's data is being replaced at the person's choice: nothing on
      // the page may be acted on until it is done (see onSyncApplying and beginSyncReplacing).
      if (syncBlocked()) {
        const a = e.target.closest('[data-act]');
        if (syncBlocks(a ? a.dataset.act : '', e.target)) { e.preventDefault(); e.stopPropagation(); return; }
      }
      const goto = e.target.closest('[data-goto]');
      if (goto && !e.target.closest('[data-act]')) {
        // Close every open modal (not just the first one in the DOM, which — with a modal opened
        // from inside another modal, e.g. Today's Agenda -> Edit Booking -> "data-goto" a project
        // link — would leave the topmost one stuck open floating over the newly-routed screen).
        UI.closeAllModals();
        route(goto.dataset.goto, goto.dataset.id);
        return;
      }
      const act = e.target.closest('[data-act]');
      if (act) {
        // H2: a save attempted from a read-only tab throws (db.js's assertWritable already
        // shows the toast) rather than silently doing nothing — catch it here, the one place
        // every data-act click funnels through, so it never surfaces as an uncaught exception in
        // the console instead of the toast the user already saw.
        // G1: any OTHER exception (an FK violation, a stubbed/thrown save, a bug) used to escape
        // uncaught — the modal stayed open with no explanation, or (worse) closed anyway leaving
        // the visitor unsure whether the save happened. Every rebuild-join-rows saver now wraps
        // its writes in DB.transaction(), so by the time an exception reaches here any partial
        // write has already been rolled back (see DB.transaction's comment) — nothing is flagged
        // dirty, so autosave can't persist a half-written record. handleActSafely funnels both the
        // synchronous throw and the async .catch() through the same reporting so a saver written
        // either way is covered identically; it deliberately leaves the modal open (no closeDim
        // call here) so the visitor's input isn't lost and can be retried once whatever caused the
        // error is fixed.
        try {
          const result = handleAct(act.dataset.act, act);
          if (result && typeof result.catch === 'function') {
            result.catch((err) => { handleActError(err); });
          }
        } catch (err) {
          handleActError(err);
        }
      }
    });

    // Clears the "this field is the one the toast meant" marker as soon as the visitor starts
    // fixing it, rather than leaving a red border on a field they've already corrected.
    document.addEventListener('input', (e) => {
      // (A time box the live breakdown marks, `data-live-mark`, is marked and unmarked by that breakdown after every change, not here.)
      if (e.target.classList && e.target.classList.contains('is-invalid') && !(e.target.dataset && e.target.dataset.liveMark)) e.target.classList.remove('is-invalid');
      // "Max below min" marks only Max Duration, but fixing it by changing Min is just as good: editing
      // either of the pair clears both markers.
      const pair = /^(ie?)-(min|max)-duration$/.exec(e.target.id || '');
      if (pair) {
        const other = document.getElementById(`${pair[1]}-${pair[2] === 'min' ? 'max' : 'min'}-duration`);
        if (other) other.classList.remove('is-invalid');
      }
    });

    // Editable vocabulary dropdowns: picking "Other" is a trigger, not a real value — open
    // the same "+ Add New" modal the button does, and snap the select back to whatever it
    // held before ("data-prev") so "Other" never sits there mid-flow (e.g. while the nested
    // modal is open, or if the user cancels it).
    document.addEventListener('change', (e) => {
      const sel = e.target.closest('select.vocab-select');
      if (sel) {
        if (sel.value === 'Other') {
          const prev = sel.dataset.prev || '';
          sel.value = prev;
          // "Other" is the way to add a new list term, which needs Admin Mode: say so and leave the
          // field as it was.
          if (!requireAdmin('add a new list term')) return;
          openAddVocab(sel.dataset.cat, sel.id, sel.dataset.label);
        } else {
          sel.dataset.prev = sel.value;
        }
        return;
      }
      // The Research Outputs card's hidden file-picker input (opened via pickOutputFile):
      // route the chosen file through the same import path the drop zone uses, then clear the
      // input so choosing the same file again still fires a fresh 'change' event.
      const fileInput = e.target.closest('[data-output-file-input]');
      if (fileInput && fileInput.files.length) {
        importOutputFile(Number(fileInput.dataset.outputFileInput), fileInput.files[0]);
        fileInput.value = '';
      }
    });

    // Research Outputs drag-and-drop: a PDF dropped onto `[data-drop-outputs]` (the Research
    // Outputs card) is logged the same way a picked file is (see importOutputFile). The
    // dragover/dragleave pair only toggles the `is-dragover` highlight class; the browser default
    // must be prevented on dragover or the drop event never fires.
    document.addEventListener('dragover', (e) => {
      const card = e.target.closest('[data-drop-outputs]');
      if (!card) return;
      e.preventDefault();
      card.classList.add('is-dragover');
    });
    document.addEventListener('dragleave', (e) => {
      const card = e.target.closest('[data-drop-outputs]');
      if (!card) return;
      card.classList.remove('is-dragover');
    });
    document.addEventListener('drop', (e) => {
      const card = e.target.closest('[data-drop-outputs]');
      if (!card) return;
      e.preventDefault();
      card.classList.remove('is-dragover');
      importOutputFile(Number(card.dataset.dropOutputs), e.dataTransfer.files[0]);
    });
  }

  /* ---------------- Admin Mode is the permission level (owner's ruling A1) ----------------
     Without it a person can make and change bookings and work inside an existing project;
     everything on the facility's side is refused. The commands refuse first (people, instruments,
     training, grants, service entries, creating / archiving / restoring / duplicating a project);
     this is the half for what is NOT a command — the Settings saves, "Add New" list terms,
     renames, backup restore, clearing data — plus the controls that open a refused dialog.
     There is no login, so this is a safeguard and not real access control (see toggleAdminMode). */
  function isAdminMode() { return UI.storage.getItem('admin-mode') === '1'; }

  // True when Admin Mode is on. Otherwise says what to do and where the switch is, and returns false.
  // `what` is a verb phrase in sentence case ("add a person"); the same words go in the controls'
  // hints (views.js adminGate), so a person is told the same thing before and after pressing.
  // Attributes for a dialog button that needs Admin Mode: its usual tooltip when on, disabled with
  // the reason when off (see Views.adminGate).
  function gateTip(what, tip) {
    return isAdminMode() ? ` data-tooltip="${esc(tip)}"` : Views.adminGate(what);
  }

  function requireAdmin(what) {
    if (isAdminMode()) return true;
    UI.toast(`Turn on Admin Mode (the switch in the top bar) to ${what}.`, 'error');
    return false;
  }

  // Every data-act that starts something only Admin Mode allows, with what to say. The dispatcher
  // refuses these before the handler runs, so a control that was switched back on from the page
  // still does nothing. The guided tour opens these dialogs by calling their functions directly,
  // which is not a change and is not refused. Saves that are not commands also check inside
  // their own function, because a dialog can outlive the switch.
  const ADMIN_ACTS = {
    'new-project': 'create a project', 'duplicate-project': 'duplicate a project',
    'archive-project': 'archive a project', 'restore-project': 'restore a project',
    'add-person': 'add a person', 'edit-person': 'edit a person',
    'retire-person': 'retire or delete a person', 'restore-person': 'restore a person',
    'ep-add-person': 'register a new person', 'app-add-person': 'register a new person', 'bk-add-person': 'register a new person',
    'training-add': 'add a training record', 'training-edit': 'edit a training record', 'training-del': 'remove a training record',
    'add-instrument': 'add an instrument', 'edit-instrument': 'edit an instrument',
    'retire-instrument': 'retire or delete an instrument', 'restore-instrument': 'restore an instrument',
    'add-grant': 'add a grant', 'edit-grant': 'edit a grant', 'retire-grant': 'retire or delete a grant', 'restore-grant': 'restore a grant',
    'add-service-entry': 'add a service entry', 'edit-service-entry': 'edit a service entry',
    'se-cancel': 'cancel a service entry', 'se-reinstate': 'reinstate a service entry',
    'save-billing-rates': 'change the billing rates', 'save-cancellation-rules': 'change the cancellation rules',
    'save-group-discounts': 'change group discounts and tiers', 'save-category-policies': 'change category billing',
    'category-rename': 'rename a booking category', 'category-remove': 'remove a booking category',
    'rename-org': 'rename or merge a lab', 'save-grant-display': 'change how grants are displayed',
    'add-tier': 'add a pricing tier', 'edit-tier': 'edit a pricing tier',
    'retire-tier': 'retire or delete a pricing tier', 'restore-tier': 'restore a pricing tier',
    'vocab-add': 'add a new list term', 'list-add': 'add a new list term', 'lists-add': 'add a term to a list',
    'restore': 'restore a backup', 'clear-data': 'clear all data', 'reset-demo-sandbox': 'reset the demo sandbox',
    'clear-security-flags': 'clear the security flags', 'keep-tag': 'keep a one-off tag in the list',
    // Turning a switch OFF (assistant-off, assistant-contacts-off, assistant-admin-off) is open to everyone; only turning it on is gated.
    // The connection card is a Settings card like the others (ruling A1): turning the connection on, saving its port and code, and making or
    // copying the code need Admin Mode. Showing the code is checked in its own handler (hiding it again is never refused).
    'assistant-on': 'turn on the assistant connection',
    'assistant-save': 'change the assistant connection settings',
    'assistant-code-generate': 'make a new pairing code',
    'assistant-code-copy': 'copy the pairing code',
    'assistant-contacts-on': 'let the assistant see contact details',
    'assistant-admin-on': 'let the assistant request admin changes',
    // Device Sync (a Settings card like the others): setting up or joining, changing the passphrase, resetting the cloud copy and choosing
    // which data to keep after a difference need Admin Mode, both the control that opens each dialog and the dialog's own button. Sync Now,
    // Reconnect, Reload and turning sync off are open to everyone (sync-now, sync-reconnect, sync-reload, sync-off).
    'sync-gdrive-client-save': 'change the Google Client ID',
    'sync-setup': 'set up or join device sync',
    'sync-setup-save': 'set up or join device sync',
    'sync-join-save': 'set up or join device sync',
    'sync-change-passphrase': 'change the sync passphrase',
    'sync-passphrase-save': 'change the sync passphrase',
    'sync-reset': 'reset the cloud copy',
    'sync-reset-save': 'reset the cloud copy',
    'sync-resolve': 'choose which synced data to keep',
    'sync-keep-mine': 'choose which synced data to keep',
    'sync-use-theirs': 'choose which synced data to keep'
  };

  // Single place wireGlobal's click handler routes every data-act exception through, sync or
  // async. err.dbReadOnly is already toasted by DB.js's assertWritable — surfacing it again here
  // would double the message, so it's swallowed silently exactly as before. Everything else is a
  // genuine failure: log it for diagnosis and tell the visitor plainly that nothing was saved,
  // in sentence case per CLAUDE.md (a toast is prose, not a control). The modal is left open on
  // purpose — closing it would look like the save succeeded.
  function handleActError(err) {
    if (err && err.dbReadOnly) return;
    console.error('Action failed:', err);
    const message = (err && err.message) ? err.message : String(err);
    UI.toast('Something went wrong and nothing was saved: ' + message, 'error');
  }

  /* Every dialog that saves through the command layer (js/commands.js) goes through here. The
     command holds the rule; this holds the conversation with the person: show a refusal as a
     toast, ask a confirmation the command says it needs, and call again once it's answered.
     Resolves to the command's result on success, or null if it was refused or the person backed
     out — so a caller reads `if (!res) return;` and leaves its dialog open.

       opts.onError(error)   mark the offending field; error.field is the command's field name
       opts.choose(choice)   answer a `choice` (resolve to one of choice.options' values, or null)

     Command messages are plain text. UI.toast sets textContent, so a toast needs nothing;
     UI.confirmModal takes HTML, so title and message are escaped here, in the one place. */
  let commandBusy = false;
  async function runCommand(name, input, opts = {}) {
    // One command at a time. The command itself runs before this function's first `await`
    // yields, but its caller only closes the dialog once the promise settles — so a second click
    // handled in the same turn (or while a confirmation is open) would run the save again. The
    // flag is held until this call settles, which is after that second click has been turned away.
    if (commandBusy) return null;
    commandBusy = true;
    try {
      return await runCommandLoop(name, input, opts);
    } finally {
      commandBusy = false;
      // A copy received from another device may have been waiting for the command to finish.
      pokeSync();
    }
  }
  async function runCommandLoop(name, input, opts) {
    const confirmed = [];
    let data = input;
    for (;;) {
      const res = Commands.run(name, data, { actor: 'ui', admin: isAdminMode(), confirmed });
      if (res.ok) return res;
      if (res.confirm) {
        const c = res.confirm;
        const ok = await UI.confirmModal(esc(c.title), esc(c.message), { danger: !!c.danger, confirmText: c.confirmText, cancelText: c.cancelText || 'Cancel' });
        if (!ok) return null;
        confirmed.push(c.code);
        continue;
      }
      if (res.choice) {
        const value = opts.choose ? await opts.choose(res.choice) : null;
        if (value == null) return null;
        data = Object.assign({}, data, { [res.choice.field]: value });
        continue;
      }
      const error = res.errors[0];
      // A refusal for want of Admin Mode says where the switch is; the command's own sentence
      // names what was refused ("Only Admin Mode can add a person").
      UI.toast(error.code === 'admin-required' ? `${error.message}. Turn on Admin Mode with the switch in the top bar.` : error.message, 'error');
      if (opts.onError) opts.onError(error);
      return null;
    }
  }

  function handleAct(act, el) {
    if (Object.prototype.hasOwnProperty.call(ADMIN_ACTS, act) && !requireAdmin(ADMIN_ACTS[act])) {
      // A refused click on a check box or a switch must not leave it showing a state it is not in: the click has already turned the
      // box over, and nothing else will turn it back (a control switched on again from the page is the case). The stored state is
      // what it was before the click.
      if (el && el.type === 'checkbox') el.checked = !el.checked;
      return;
    }
    switch (act) {
      case 'toggle-sidebar': return toggleSidebar();
      case 'theme-toggle': return UI.toggleTheme();
      case 'tour': return startTour();
      case 'open-startup-modal': return openStartupModal();
      case 'load-sample-data': {
        // DB.seedSampleData() now refuses outside demo mode (see db.js), so this Settings
        // action no longer seeds the CURRENT (real) database in place — it hands the user off
        // to the demo sandbox instead, in its own tab against its own separate storage. The
        // button's markup lives in views.js so it cannot be a plain <a>; openInNewTab
        // synthesises one, which keeps both the popup-blocker immunity and the noopener
        // isolation a bare window.open would trade away. See its comment for why that matters.
        openInNewTab('?demo=1');
        return;
      }
      case 'reset-demo-sandbox': {
        // (Admin Mode is required: see ADMIN_ACTS.)
        // Surfaced from the demo banner (showDemoBanner), not from Settings — this data-act
        // only ever fires inside a demo tab, where DB.seedSampleData({ force: true }) is
        // allowed to actually re-seed over existing sandbox data.
        UI.confirmModal('Reset Sandbox?', 'This restores the demo sandbox to its original sample data. Anything you changed here will be lost. This does not affect your real facility records.', { danger: true, confirmText: 'Reset Sandbox' }).then(async (yes) => {
          if (yes && requireAdmin('reset the demo sandbox')) {
            // Item 4 (second review): seedSampleData() calls clearAllData(), which now propagates
            // an upload-deletion failure instead of swallowing it — report that honestly rather
            // than claiming the sandbox was reset.
            try {
              await withWholeDb(() => DB.seedSampleData({ force: true }));
            } catch (e) {
              console.error('seedSampleData failed', e);
              UI.toast('Could not reset the demo sandbox: ' + e.message, 'error');
              return;
            }
            refresh();
            UI.toast('Demo sandbox reset to its original sample data.');
          }
        });
        return;
      }
      case 'clear-data': {
        UI.confirmModal('Clear All Facility Data', 'Are you sure you want to delete all projects, people, instruments, milestones, and bookings? This cannot be undone.' + syncClearSentence(), { danger: true, confirmText: 'Delete Everything' }).then(async (yes) => {
          if (yes && requireAdmin('clear all data')) {
            // Item 4 (second review): clearAllData() now propagates an upload-deletion failure
            // instead of swallowing it — report that honestly rather than claiming success.
            try {
              if (!(await clearAllDataHere())) return;
            } catch (e) {
              console.error('clearAllData failed', e);
              UI.toast('Could not fully clear the database: ' + e.message, 'error');
              return;
            }
            refresh();
            UI.toast('All facility data cleared.');
          }
        });
        return;
      }
      case 'backup': return doBackup();
      case 'restore': return doRestore();
      case 'toggle-admin-mode': return toggleAdminMode();
      case 'save-billing-rates': return saveBillingRates();
      case 'save-cancellation-rules': return saveCancellationRules();
      case 'assistant-on': return turnOnAssistant(el);
      case 'assistant-off': return turnOffAssistant(el);
      case 'clear-security-flags': return clearSecurityFlags();
      case 'keep-tag': return keepOneOffTag(el.dataset.tag);
      case 'assistant-save': return saveAssistantSettings();
      case 'assistant-code-toggle': return toggleAssistantCodeVisible(el);
      case 'assistant-code-generate': return generateAssistantCode();
      case 'assistant-code-copy': return copyAssistantCode();
      case 'assistant-contacts-on': return allowAssistantContacts(el);
      case 'assistant-contacts-off': return hideAssistantContacts();
      case 'assistant-admin-on': return allowAssistantAdmin(el);
      case 'assistant-admin-off': return stopAssistantAdmin();
      case 'sync-gdrive-client-save': return saveGoogleClientId();
      case 'sync-choose': return syncChoose(el);
      case 'sync-setup': return startSyncSetup();
      case 'sync-setup-save': return syncSetUpSave();
      case 'sync-join-save': return syncJoinSave();
      case 'sync-now': return syncNowClicked();
      case 'sync-reconnect': return syncReconnect();
      case 'sync-reload': return syncReload();
      case 'sync-off': return syncTurnOff();
      case 'sync-change-passphrase': return openSyncPassphraseDialog();
      case 'sync-passphrase-save': return syncPassphraseSave();
      case 'sync-reset': return openSyncResetDialog();
      case 'sync-reset-save': return syncResetSave();
      case 'sync-resolve': return openSyncConflictDialog();
      case 'sync-keep-mine': return syncKeepMine();
      case 'sync-use-theirs': return syncUseTheirs(el);
      case 'sync-pass-toggle': return toggleSyncPassphrases(el);
      case 'sync-indicator': return syncIndicatorClicked();
      case 'save-group-discounts': return saveGroupDiscounts();
      case 'save-category-policies': return saveCategoryPolicies();
      case 'rename-org': return renameOrgFromSettings();
      case 'save-grant-display': return saveGrantDisplay();

      // Pricing Tiers CRUD (Settings)
      case 'add-tier': return addPricingTier();
      case 'pt-save': return ptSave();
      case 'edit-tier': return editPricingTier(el.dataset.id);
      case 'pt-edit-save': return ptEditSave(el.dataset.id);
      case 'retire-tier': return retirePricingTier(el.dataset.id);
      case 'restore-tier': return restorePricingTier(el.dataset.id);
      case 'choose-auto-backup-folder': return chooseAutoBackupFolder();
      case 'disable-auto-backup-folder': return disableAutoBackupFolder();
      case 'regrant-auto-backup-folder': return regrantAutoBackupFolder();
      case 'cal-prev': return Views.navCalendar(-1);
      case 'cal-next': return Views.navCalendar(1);
      case 'cal-today': return Views.calToday();
      case 'cal-mode': return Views.setCalMode(el.dataset.mode);
      case 'open-today-modal': return openTodayModal();
      case 'close': {
        // Close the TOPMOST modal (so a nested "+ Add New" / "Register person" modal
        // dismisses itself, not the form underneath it).
        const dims = document.querySelectorAll('.modal-dim');
        const top = dims[dims.length - 1];
        if (top) { const cb = top._onDismiss; UI.closeDim(top); if (cb) cb(); }
        return;
      }

      // Editable vocabulary dropdowns
      case 'vocab-add': return openAddVocab(el.dataset.cat, el.dataset.target, el.dataset.label);
      case 'vocab-save': return vocabSave(el.dataset.cat, el.dataset.target);
      case 'lists-add': return addListTerm(el.dataset.list);

      // Free-list dropdowns (Lab / Group, Department) — "+ Add New"
      case 'list-add': return openAddListValue(el.dataset.target, el.dataset.title, el.dataset.cat);
      case 'list-save': return listAddSave(el.dataset.target, el.dataset.cat);

      // Booking: register a new person without leaving the booking form
      case 'bk-add-person': return bookingAddPerson();

      // Projects CRUD
      case 'new-project': return newProject();
      case 'np-save': return npSave();
      case 'edit-project': return editProject(el.dataset.id || ctx.project);
      case 'ep-save': return epSave(el.dataset.id);
      case 'ep-add-person': return editProjectAddPerson();
      case 'app-add-person': return addProjectPersonRegister();
      case 'set-project-status': return setProjectStatus(el.dataset.status);
      case 'duplicate-project': return duplicateProject(el.dataset.id || ctx.project);
      case 'archive-project': return archiveProject();
      case 'restore-project': return restoreProject(el.dataset.id);

      // Grants CRUD (Settings)
      case 'add-grant': return addGrant();
      case 'g-save': return gSave();
      case 'edit-grant': return editGrant(el.dataset.id);
      case 'g-edit-save': return gEditSave(el.dataset.id);
      case 'retire-grant': return retireGrant(el.dataset.id);
      case 'restore-grant': return restoreGrant(el.dataset.id);

      // Service Entries CRUD (roadmap 2.3)
      case 'add-service-entry': return newServiceEntry(el.dataset.projectId || ctx.project);
      case 'se-save': return seSave();
      case 'edit-service-entry': return editServiceEntry(el.dataset.id);
      case 'se-edit-save': return seEditSave(el.dataset.id);
      case 'se-cancel': return cancelServiceEntry(el.dataset.id);
      case 'se-reinstate': return reinstateServiceEntry(el.dataset.id);

      // Clipboard
      case 'copy': return UI.copyToClipboard(el.dataset.copy, el.dataset.copyLabel || 'Copied to clipboard');

      // Exports
      case 'export-xlsx': return Exports.exportXlsx(ctx.project);
      case 'export-docx': return Exports.exportDocx(ctx.project);
      case 'export-pdf': return Exports.exportPdf(ctx.project);
      case 'export-all-xlsx': return Exports.exportAllXlsx();
      case 'rep-preset': return Reports.setPreset(el.dataset.range);
      case 'rep-toggle-lab-consults': { Reports.setLabConsultsEnabled(el.checked); refresh(); return; }
      case 'export-reports-xlsx': { const r = Reports.getRange(); return Exports.exportReportsXlsx(r.from, r.to); }
      case 'rep-custom': return repCustom();
      case 'rep-custom-run': return repCustomRun();
      case 'rep-custom-export': return repCustomExport();

      // Milestones CRUD & Toggle
      case 'add-milestone': return addMilestone();
      case 'ms-save': return msSave();
      case 'edit-milestone': return editMilestone(el.dataset.id);
      case 'ms-edit-save': return msEditSave(el.dataset.id);
      case 'toggle-ms-status': return openMilestoneStatusPicker(el.dataset.id);
      case 'ms-del': return msDel(el.dataset.id);

      // People CRUD
      case 'add-person': return addPerson();
      case 'p-save': return pSave();
      case 'edit-person': return editPerson(el.dataset.id);
      case 'p-edit-save': return pEditSave(el.dataset.id);
      case 'retire-person': return retirePerson(el.dataset.id);
      case 'restore-person': return restorePerson(el.dataset.id);
      case 'training-add': return openTrainingModal(null, el.dataset.personId);
      case 'training-edit': return openTrainingModal(el.dataset.id);
      case 'training-save': return trainingSave(el.dataset.id, el.dataset.personId);
      case 'training-del': return removeTraining(el.dataset.id);
      case 'export-activity-certificate': {
        const f = document.getElementById('cert-from'), t = document.getElementById('cert-to');
        return Exports.exportActivityCertificate(el.dataset.id, f ? f.value : '', t ? t.value : '');
      }

      // Project Collaborators & Instruments link
      case 'add-project-person': return addProjectPerson();
      case 'app-person-save': return appPersonSave();
      case 'remove-project-person': return removeProjectPerson(el.dataset.id);
      case 'add-project-instrument': return addProjectInstrument();
      case 'app-inst-save': return appInstSave();
      case 'remove-project-instrument': return removeProjectInstrument(el.dataset.id);

      // Instruments CRUD
      case 'add-instrument': return addInstrument();
      case 'i-save': return iSave();
      case 'edit-instrument': return editInstrument(el.dataset.id);
      case 'i-edit-save': return iEditSave(el.dataset.id);
      case 'retire-instrument': return retireInstrument(el.dataset.id);
      case 'restore-instrument': return restoreInstrument(el.dataset.id);

      // Bookings (Meetings) CRUD
      case 'new-booking': return newBooking(el.dataset.date, ctx.project, el.dataset.start, el.dataset.end, el.dataset.inst);
      case 'add-meeting': return newBooking(UI.today(), ctx.project);
      case 'booking-save': return bookingSave();
      case 'edit-booking': return editBooking(el.dataset.id);
      case 'booking-edit-save': return bookingEditSave(el.dataset.id);
      case 'meeting-cancel': return cancelBooking(el.dataset.id);
      case 'booking-reinstate': return reinstateBooking(el.dataset.id, el);
      case 'booking-del': return deleteBookingFromModal(el.dataset.id, el);
      case 'email-attendees': return emailAttendees(el.dataset.id);
      case 'email-open-blank': return void (window.location.href = 'mailto:');
      case 'bom-group-revoke': return handleGroupRevoke(el.closest('.modal'), el.closest('.modal')._bomIds);
      case 'bom-group-apply': return handleGroupReapply(el.closest('.modal'), el.closest('.modal')._bomIds);
      case 'category-rename': return renameCategoryFromSettings(el.dataset.category);
      case 'category-remove': return removeCategoryFromSettings(el.dataset.category);

      // Custom KV Fields CRUD
      case 'kv-add': return addKV();
      case 'kv-save': return kvSave();
      case 'kv-edit': return editKV(el.dataset.id);
      case 'kv-edit-save': return kvEditSave(el.dataset.id);
      case 'kv-del': return kvDel(el.dataset.id);

      // Research Outputs CRUD (roadmap 3.3)
      case 'output-add': return addOutput(el.dataset.projectId || ctx.project);
      case 'output-save': return outputSave();
      case 'output-view': return viewOutput(el.dataset.id);
      case 'output-edit': {
        // Opened from the read-only view dialog: dismiss that dialog first so it cannot sit
        // behind the edit form showing stale values after a save.
        const dim = el.closest('.modal-dim');
        if (dim) UI.closeDim(dim);
        return editOutput(el.dataset.id);
      }
      case 'output-edit-save': return outputEditSave(el.dataset.id);
      case 'output-del': return outputDel(el.dataset.id);
      case 'output-pick-file': return pickOutputFile(el.dataset.projectId || ctx.project);

      // Files CRUD
      case 'add-file': return addFile();
      case 'f-save': return fSave();
      case 'download-file': return downloadFile(el.dataset.id, el.dataset.name);
      case 'file-del': return deleteFile(el.dataset.id);
    }
  }

  /* ---------------- Project Creation with Inline Person Adding ---------------- */
  function newProject() {
    const peopleList = DB.rows('SELECT id, name, type, organization FROM people WHERE is_retired=0 ORDER BY name');

    UI.openModal(`
      <div class="head"><span class="modal-title">${ic('folder')} Initiate Facility Project</span></div>
      <div class="body"><div class="stack">
        <div class="field">
          <label>Project Title *</label>
          <input class="input" id="np-title" placeholder="e.g. Multiplex Confocal Imaging of Pancreatic Islets" />
        </div>
        <div class="grid cols-2">
          ${vocabField({ category: 'STATUS', id: 'np-status', label: 'Status', selected: 'Initiated', placeholder: '-- Select Status --' })}
          <div class="field">
            <label>Priority</label>
            <select class="input" id="np-priority">${C.PRIORITY.map((pr) => `<option value="${pr}" ${pr === 'Medium' ? 'selected' : ''}>${pr}</option>`).join('')}</select>
          </div>
        </div>

        <!-- PI Selection with inline Add option -->
        <div class="field">
          <label>Principal Investigator (PI)</label>
          <select class="input" id="np-pi">
            <option value="">-- Select Existing Person or Leave Blank --</option>
            ${peopleList.map((pe) => `<option value="${pe.id}">${esc(pe.name)} (${esc(pe.type)}${pe.organization ? ' • ' + esc(pe.organization) : ''})</option>`).join('')}
          </select>
        </div>

        <!-- Inline New Person Section -->
        <div class="card" style="background:var(--surface-2);border-style:dashed;padding:12px">
          <div class="reg-person-head"><span class="reg-person-avatar">${ic('user')}</span><span style="font-weight:600;font-size:12.5px">Or Register New Person / PI Now</span></div>
          <div class="grid cols-2">
            <div class="field"><label>First Name</label><input class="input" id="np-p-first" placeholder="e.g. Elena" /></div>
            <div class="field"><label>Last Name</label><input class="input" id="np-p-last" placeholder="e.g. Rostova" /></div>
          </div>
          <div class="grid cols-2 mt-8">
            ${vocabField({ category: 'PERSON_TYPES', id: 'np-p-type', label: 'Position / Role', selected: 'PI' })}
            ${listPickerField({ id: 'np-p-org', label: 'Lab / Group / Company', values: orgNames(), modalTitle: 'Lab / Group / Company', category: 'ORG' })}
          </div>
          <div class="mt-8">${personIdentifierFields('np-p', null)}</div>
        </div>


        <div class="grid cols-3">
          ${vocabField({ category: 'MODALITY', id: 'np-modality', label: 'Modality / Technique', placeholder: '-- Select Modality --' })}
          ${vocabField({ category: 'FUNDING', id: 'np-funding', label: 'Funding Source', placeholder: '-- Select Funding --' })}
          ${grantSelectField('np-grant', null)}
        </div>
        <div class="grid cols-2">
          ${vocabField({ category: 'SAMPLE', id: 'np-sample', label: 'Sample Type', placeholder: '-- Select Sample --' })}
          <div class="field">
            <label>Risk / Status Flags</label>
            <div class="chips">
              ${C.FLAGS.map((fl) => `<span class="chip" data-flag="${fl}">${fl}</span>`).join('')}
            </div>
          </div>
        </div>
        <div class="grid cols-2">
          <div class="field"><label>Start Date</label><input type="date" class="input" id="np-start" value="${UI.today()}" /></div>
          <div class="field"><label>Target End Date</label><input type="date" class="input" id="np-end" /></div>
        </div>
        <div class="field"><label>Tags (comma-separated)</label><input class="input" id="np-tags" placeholder="e.g. live-cell, grant-aim-1, time-lapse" /></div>
        <div class="field"><label>Scope &amp; Protocol Notes</label><textarea class="input" id="np-notes" placeholder="Objectives, imaging parameters, antibody details..."></textarea></div>
      </div></div>
      <div class="foot">
        <button class="btn btn-secondary" data-act="close">Cancel</button>
        <button class="btn btn-primary" data-act="np-save">Create Project</button>
      </div>`, (m) => {
      m.querySelectorAll('[data-flag]').forEach((c) => (c.onclick = () => c.classList.toggle('on')));
    });
  }

  /* A date input can only show a real YYYY-MM-DD day; a stored '2026/11/05' or a blank renders as
     an empty box. An edit dialog that reads that empty box back and sends it would overwrite the
     stored value with nothing (or, for a service entry, with today) on an unrelated edit. So an
     edit dialog marks each date input with what is stored (`dateStored`), and the reader
     (`dateSent`) returns undefined — "do not send this field" — when the box is empty, something
     non-empty was stored, and the box could not have shown it. A stored value the box DID show,
     then cleared by the person, is sent as the empty value. A BLANK stored value that is still
     blank is sent as before, except where the command would turn a blank into something else
     (a service entry's blank becomes today): there `keepBlank` leaves it unsent too. */
  function isShowableDate(v) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v || '')) return false;
    const [y, mo, d] = v.split('-').map(Number);
    const dt = new Date(Date.UTC(y, mo - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
  }
  function dateStored(stored) { return ` data-stored="${esc(stored == null ? '' : String(stored))}"`; }
  function dateSent(el, keepBlank) {
    if (!el) return undefined;
    const stored = (el.dataset || {}).stored; // a bare stand-in input in a unit test has no dataset
    if (el.value !== '' || stored === undefined) return el.value;
    if (stored === '') return keepBlank ? undefined : el.value;
    return isShowableDate(stored) ? el.value : undefined;
  }
  /* Times work the way dates do. A time stored without its leading zero ("9:00", from an older version) is not one a time box can
     show, and the command only accepts "09:00": the box shows the padded time, and the command knows "9:00" and "09:00" are the same
     time, so an unrelated edit leaves the stored text and the price alone (a time the person really changes is stored padded).
     A stored text that cannot be shown at all (not a time of day) leaves the box blank and is left unsent while it stays blank. */
  const timeShown = (t) => UI.timeShown(t);
  function timeSent(el) {
    if (!el) return undefined;
    const stored = (el.dataset || {}).stored;
    if (el.value !== '' || stored === undefined || stored === '') return el.value;
    // A stored text that is not a time leaves the box blank. While the person has not touched the box it is left unsent (the stored text
    // stays); once they have typed in it and cleared it again, the blank is what they asked for.
    if (el.dataset.touched === '1') return el.value;
    return timeShown(stored) ? el.value : undefined;
  }
  /* The booking's own start and end, as a save sends them. A box that could not show its stored text and has not been touched is left out
     (`undefined`), so the stored text stays. One more rule, the BOTH-BLANK rule: a booking needs both times or neither, and a person looking
     at two blank boxes cannot see that one of them holds a stored text. So when one end is such a kept text and the other end was cleared by
     the person, "clear one" means "clear both", and both are sent blank. A booking with instruments or staff then gets the command's own
     answer ("needs a start and an end time"), which the dialog already shows under the total (bookings.price's `problems`) before Save. */
  function timesSent(startEl, endEl) {
    let start = timeSent(startEl); let end = timeSent(endEl);
    if ((start === undefined) !== (end === undefined)) {
      const other = start === undefined ? endEl : startEl;
      if (timeCleared(other)) { start = ''; end = ''; }
    }
    return { start, end };
  }
  // A time box the person emptied: it is blank, something was stored (a time they cleared, or a text they typed over and cleared again).
  function timeCleared(el) {
    if (!el || el.value !== '') return false;
    const stored = (el.dataset || {}).stored;
    return !!stored && (el.dataset.touched === '1' || !!timeShown(stored));
  }
  /* A staff member's billing window, as a save sends it, from the dialog's stash (`m._bom.staffWindows[id]`: what the boxes show, what is
     stored, and which box the person has typed in). A box that could not show its stored text and is untouched is left out. Blank in both
     boxes means the whole booking, so when BOTH boxes are blank, the window holds a stored text the boxes cannot show and the person cleared
     either box, both are sent blank: otherwise the window would have one end and the command would refuse it, with both boxes looking
     blank. A box that holds a time is always sent as it reads: a typed time is never thrown away (a window with one end is then the
     command's to refuse, and bookings.price lists it under the total before Save). */
  function windowSent(w) {
    const odd = (stored) => !!stored && !timeShown(stored);
    const keepStart = !w.startTouched && !w.start && odd(w.storedStart);
    const keepEnd = !w.endTouched && !w.end && odd(w.storedEnd);
    const clearedStart = !!w.startTouched && !w.start;
    const clearedEnd = !!w.endTouched && !w.end;
    if (!w.start && !w.end && (odd(w.storedStart) || odd(w.storedEnd)) && (clearedStart || clearedEnd)) return { start: '', end: '' };
    const out = {};
    if (!keepStart) out.start = w.start || '';
    if (!keepEnd) out.end = w.end || '';
    return out;
  }
  /* The line beside a time box that holds a stored text which is not a time ("9:7"): the box cannot show it, and it would otherwise look empty.
     `clears` is true when Save will send that end blank (so the text is cleared): the wording then says so. It is worked out by
     `repaintTimeHints` from `timesSent` / `windowSent`, the very functions Save uses, never from a second copy of their rule. */
  function storedTimeHintText(t, label, clears) {
    return `${label ? esc(label) + ' ' : ''}Stored: <bdi class="stored-time-text">${esc(UI.visibleText(t))}</bdi> \u2014 not a time; ${clears ? 'saving will clear it.' : 'type a time to replace it.'}`;
  }
  function storedTimeHint(stored, label, attrs) {
    const t = stored == null ? '' : String(stored);
    if (!t || timeShown(t)) return '';
    return `<div class="faint small stored-time-hint"${attrs || ''}>${storedTimeHintText(t, label, false)}</div>`;
  }
  // Repaints every stored-text hint of the open booking dialog (the booking's own boxes and each staff window) from what Save would send.
  function repaintTimeHints(m, ids) {
    const startEl = ids.start && m.querySelector('#' + ids.start);
    const endEl = ids.end && m.querySelector('#' + ids.end);
    if (startEl && endEl) {
      const sent = timesSent(startEl, endEl);
      [[startEl, sent.start], [endEl, sent.end]].forEach(([el, v]) => {
        const hint = el.parentElement && el.parentElement.querySelector('.stored-time-hint');
        if (!hint) return;
        hint.hidden = el.value !== '';
        hint.innerHTML = storedTimeHintText(String(el.dataset.stored || ''), '', v === '');
      });
    }
    m.querySelectorAll('.stored-time-hint[data-staff-id]').forEach((hint) => {
      const w = (m._bom && m._bom.staffWindows[hint.dataset.staffId]) || {};
      const which = hint.dataset.which;
      const sent = windowSent(w);
      hint.hidden = !!w[which];
      hint.innerHTML = storedTimeHintText(String(which === 'start' ? w.storedStart : w.storedEnd), which === 'start' ? 'Start time.' : 'End time.', sent[which] === '');
    });
  }
  // Sets input[key] only when the date input says it should be sent.
  function putDate(input, key, el, keepBlank) { const v = dateSent(el, keepBlank); if (v !== undefined) input[key] = v; return input; }

  // Reads the open New Project / Edit Project dialog into the shape projects.create / .update
  // take. `prefix` is 'np' for the new dialog and 'ep' for the edit one — same fields, different ids.
  function readProjectForm(m, prefix) {
    const val = (id) => m.querySelector(`#${prefix}-${id}`).value;
    const grantEl = m.querySelector(`#${prefix}-grant`);
    const input = {
      title: val('title'), status: val('status'), priority: val('priority'),
      piId: val('pi') ? Number(val('pi')) : null,
      modality: val('modality'), funding: val('funding'), sample: val('sample'),
      grantId: grantEl && grantEl.value ? Number(grantEl.value) : null,
      flags: [...m.querySelectorAll('[data-flag].on')].map((c) => c.dataset.flag),
      tags: val('tags'), notes: val('notes')
    };
    putDate(input, 'startDate', m.querySelector(`#${prefix}-start`));
    putDate(input, 'endDate', m.querySelector(`#${prefix}-end`));
    return input;
  }
  // The command names the field; the dialog knows which input that is. The new-person fields are
  // the people.create step inside projects.create, which names its own fields (name, type, ...).
  function markProjectField(m, prefix) {
    const inputs = {
      title: 'title', code: 'code', status: 'status', priority: 'priority', piId: 'pi', grantId: 'grant',
      modality: 'modality', funding: 'funding', sample: 'sample', startDate: 'start', endDate: 'end',
      'newPi.firstName': 'p-first', name: 'p-first', type: 'p-type', email: 'p-email', mobile: 'p-mobile', workId: 'p-workid',
      orcid: 'p-orcid', otherId: 'p-otherid', organization: 'p-org'
    };
    return (error) => {
      // A new PI with no identifier is refused as a whole: mark all five boxes.
      const ids = error.code === 'identifier-required' ? ['p-email', 'p-mobile', 'p-workid', 'p-orcid', 'p-otherid'] : [inputs[error.field]];
      ids.forEach((id) => { const el = id && m.querySelector(`#${prefix}-${id}`); if (el) el.classList.add('is-invalid'); });
    };
  }

  async function npSave() {
    const m = UI.topModal();
    const input = readProjectForm(m, 'np');
    // A person typed into the inline "register new" form becomes the PI instead of the select's
    // choice; the command refuses both at once, so only one of the two is sent.
    const val = (id) => m.querySelector(`#np-${id}`).value;
    if (val('p-first').trim() || val('p-last').trim()) {
      delete input.piId;
      input.newPi = {
        firstName: val('p-first'), lastName: val('p-last'), type: val('p-type'), organization: val('p-org'),
        email: val('p-email'), mobile: val('p-mobile'), workId: val('p-workid'), orcid: val('p-orcid'), otherId: val('p-otherid')
      };
    }
    const res = await runCommand('projects.create', input, { onError: markProjectField(m, 'np') });
    if (!res) return;

    if (res.data && res.data.person) UI.toast(`Registered ${res.data.person.name} (${res.data.person.type})`);
    UI.closeDim(m.closest('.modal-dim'));
    UI.toast(res.message);
    route('project', res.id);
  }

  // Priority <select> options for Edit Project: the three on the list, plus whatever the project
  // already holds if it is not one of them (older data) — and a blank choice only when the stored
  // priority is itself blank. Without that the select would show the first option and an unrelated
  // save would overwrite the stored value (the same reason vocabField keeps a stored term).
  function priorityOptions(current) {
    const list = C.PRIORITY.slice();
    const stored = current == null ? '' : String(current);
    const extra = stored && !list.includes(stored) ? `<option value="${esc(stored)}" selected>${esc(UI.visibleText(stored))}</option>` : '';
    const blank = stored === '' ? '<option value="" selected>-- Not Set --</option>' : '';
    return blank + extra + list.map((pr) => `<option value="${pr}" ${pr === stored ? 'selected' : ''}>${pr}</option>`).join('');
  }

  // One line of a person <option>, shared by the pickers that inject a freshly registered person.
  function personOptionHtml(pe, selected) {
    return `<option value="${pe.id}" ${selected ? 'selected' : ''}>${esc(UI.retiredName(pe.name, pe.is_retired))} (${esc(pe.type)}${pe.organization ? ' • ' + esc(pe.organization) : ''})</option>`;
  }

  function editProject(id) {
    const p = DB.row('SELECT * FROM projects WHERE id=?', [id]);
    if (!p) return;
    const currentFlags = (p.flags || '').split(',').filter(Boolean);
    // A flag the project holds that is not on the chip list (older data) still gets a selected
    // chip, so saving the form sends it back instead of removing it.
    const otherFlags = currentFlags.filter((fl) => !C.FLAGS.includes(fl));
    // A retired person stays listed only if they are this project's current PI — otherwise
    // re-saving the form would quietly drop the PI this project historically had.
    const pis = DB.rows('SELECT id, name, type, organization, is_retired FROM people ORDER BY name')
      .filter((pe) => !pe.is_retired || pe.id === p.pi_id);

    UI.openModal(`
      <div class="head"><span class="modal-title">${ic('edit')} Edit Project Details</span></div>
      <div class="body"><div class="stack">
        <div class="field"><label>Project Title *</label><input class="input" id="ep-title" value="${esc(p.title)}" /></div>
        <div class="grid cols-3">
          <div class="field"><label>Project Code</label><input class="input" id="ep-code" value="${esc(p.code)}" /></div>
          ${vocabField({ category: 'STATUS', id: 'ep-status', label: 'Status', selected: p.status, placeholder: '-- Select Status --' })}
          <div class="field"><label>Priority</label><select class="input" id="ep-priority">${priorityOptions(p.priority)}</select></div>
        </div>
        
        <div class="grid cols-2">
          <div class="field">
            <div class="field-vocab-head">
              <label>Principal Investigator (PI)</label>
              <button type="button" class="btn btn-secondary btn-sm vocab-add-btn" data-act="ep-add-person"${gateTip('register a new person', 'Register new researcher or PI')}>${ic('plus')} New Member</button>
            </div>
            <select class="input" id="ep-pi">
              <option value="">-- Select or None --</option>
              ${pis.map((pe) => personOptionHtml(pe, pe.id === p.pi_id)).join('')}
            </select>
          </div>
          ${vocabField({ category: 'MODALITY', id: 'ep-modality', label: 'Modality / Technique', selected: p.modality, placeholder: '-- Select Modality --' })}
        </div>
        <div class="grid cols-3">
          ${vocabField({ category: 'FUNDING', id: 'ep-funding', label: 'Funding Source', selected: p.funding, placeholder: '-- Select Funding --' })}
          ${vocabField({ category: 'SAMPLE', id: 'ep-sample', label: 'Sample Type', selected: p.sample, placeholder: '-- Select Sample --' })}
          ${grantSelectField('ep-grant', p.grant_id, { keepMissing: true })}
        </div>
        <div class="field">
          <label>Risk / Status Flags</label>
          <div class="chips">
            ${C.FLAGS.map((fl) => `<span class="chip ${currentFlags.includes(fl) ? 'on' : ''}" data-flag="${fl}">${fl}</span>`).join('')}
            ${otherFlags.map((fl) => `<span class="chip on" data-flag="${esc(fl)}">${esc(fl)}</span>`).join('')}
          </div>
        </div>
        <div class="grid cols-2">
          <div class="field"><label>Start Date</label><input type="date" class="input" id="ep-start" value="${esc(p.start_date || '')}"${dateStored(p.start_date)} /></div>
          <div class="field"><label>Target End Date</label><input type="date" class="input" id="ep-end" value="${esc(p.end_date || '')}"${dateStored(p.end_date)} /></div>
        </div>
        <div class="field"><label>Tags (comma-separated)</label><input class="input" id="ep-tags" value="${esc(p.tags || '')}" /></div>
        <div class="field"><label>Project Notes &amp; Scope</label><textarea class="input" id="ep-notes">${esc(p.notes || '')}</textarea></div>
      </div></div>
      <div class="foot">
        <button class="btn btn-secondary" data-act="close">Cancel</button>
        <button class="btn btn-primary" data-act="ep-save" data-id="${p.id}">Save Changes</button>
      </div>`, (m) => {
      m.querySelectorAll('[data-flag]').forEach((c) => (c.onclick = () => c.classList.toggle('on')));
    });
  }

  // "New Member" beside the PI select of an open Edit Project dialog. The person is registered in
  // a dialog on top of it; when that saves, the new person joins the PI select of the SAME open
  // form and is selected there — everything already typed stays, and nothing is saved until the
  // person presses Save Changes.
  function editProjectAddPerson() {
    const form = UI.topModal();
    addPerson((newPersonId) => injectPersonOption(form, '#ep-pi', newPersonId));
  }

  // Adds the person just registered to the <select> `selector` inside the still-open `form` and
  // selects them. Does nothing if that form has been closed in the meantime.
  function injectPersonOption(form, selector, personId) {
    const sel = form && document.body.contains(form) ? form.querySelector(selector) : null;
    const pe = DB.row('SELECT id, name, type, organization, is_retired FROM people WHERE id=?', [personId]);
    if (!sel || !pe) return null;
    // The "nobody to choose" placeholder of Add Team Member has an empty value; it goes once
    // there is somebody to choose.
    if (sel.id === 'app-person-id') [...sel.options].forEach((o) => { if (o.value === '') o.remove(); });
    sel.insertAdjacentHTML('beforeend', personOptionHtml(pe, true));
    sel.value = String(pe.id);
    return sel;
  }

  async function epSave(id) {
    const m = UI.topModal();
    // The PI is always sent (null when the select is blank): the command re-syncs the PI's team
    // row only when it is sent, and this dialog always has shown who the PI is.
    const input = Object.assign({ id: Number(id), code: m.querySelector('#ep-code').value }, readProjectForm(m, 'ep'));
    const res = await runCommand('projects.update', input, { onError: markProjectField(m, 'ep') });
    if (!res) return;
    UI.closeDim(m.closest('.modal-dim'));
    UI.toast(res.message);
    refresh();
  }

  async function setProjectStatus(status) {
    if (!ctx.project) return;
    const res = await runCommand('projects.setStatus', { id: ctx.project, status });
    if (!res) return;
    UI.toast(res.message);
    refresh();
  }

  /* Archiving, not deleting. A project is the thread tying together who worked on it, which
     instruments ran, and what was billed — deleting it would destroy the facility's record of
     work it actually did and money it actually charged. Archiving keeps every one of those
     records and only takes the project out of the day-to-day registry. Reversible.

     As with people and instruments, an empty project nothing references — a mistyped entry —
     can still be deleted outright. Which of the two happens, the wording of the question and the
     explicit child-row cleanup are all in projects.archive (js/commands-projects.js); this only
     asks, reports and navigates. */
  async function archiveProject() {
    if (!ctx.project) return;
    const res = await runCommand('projects.archive', { id: ctx.project });
    if (!res) return;

    // Uploaded files are blobs in the browser's storage, not rows, so clearing them is not part
    // of the command's database save: the command names them, and this clears them once the
    // delete is done — awaited, so a failure is reported rather than assumed away.
    const uploadPaths = (res.data && res.data.uploadPaths) || [];
    if (res.data && res.data.outcome === 'deleted' && uploadPaths.length) {
      try {
        await DB.deleteUploads(uploadPaths);
      } catch (e) {
        console.error('deleteUploads failed', e);
        UI.toast('Project deleted, but some of its attached files could not be fully cleared from local storage.', 'error');
        route('projects');
        return;
      }
    }
    UI.toast(res.message);
    route('projects');
  }

  async function restoreProject(id) {
    const res = await runCommand('projects.restore', { id: id ? Number(id) : ctx.project });
    if (!res) return;
    UI.toast(res.message);
    refresh();
  }

  // Clone a project as a starting template. What is copied, what is left out (retired assignees
  // included) and the "(Copy)" title question are all in projects.duplicate; this opens the copy.
  async function duplicateProject(id) {
    const res = await runCommand('projects.duplicate', { id: Number(id) });
    if (!res) return;
    UI.toast(res.message);
    route('project', res.id);
  }

  /* ---------------- Milestone Modals & Status Toggle ---------------- */
  function addMilestone() {
    const ppl = DB.rows('SELECT id, name, type, organization FROM people WHERE is_retired=0 ORDER BY name');
    const inst = DB.rows('SELECT id, name FROM instruments WHERE is_retired=0 ORDER BY name');

    UI.openModal(`
      <div class="head"><span class="modal-title">${ic('target')} Add Deliverable / Milestone</span></div>
      <div class="body"><div class="stack">
        <div class="field"><label>Milestone Title *</label><input class="input" id="ms-name" placeholder="e.g. Sample preparation &amp; fluorophore labeling" /></div>
        <div class="grid cols-2">
          <div class="field"><label>Due Date</label><input type="date" class="input" id="ms-due" value="${UI.today()}" /></div>
          <div class="field"><label>Status</label><select class="input" id="ms-status">${C.MS_STATUS.map((s) => `<option value="${s}">${esc(UI.msStatusLabel(s))}</option>`).join('')}</select></div>
        </div>
        <div class="field"><label>Notes / Deliverables</label><input class="input" id="ms-note" placeholder="Specific criteria for completion..." /></div>
        <div class="field"><label>Assign Responsible People</label><div class="chips">${ppl.map((r) => `<span class="chip" data-owner="${r.id}">${esc(r.name)} (${esc(r.type)}${r.organization ? ' • ' + esc(r.organization) : ''})</span>`).join('')}</div></div>
        <div class="field"><label>Assign Core Instruments</label><div class="chips">${inst.map((r) => `<span class="chip" data-inst="${r.id}">${esc(r.name)}</span>`).join('')}</div></div>
      </div></div>
      <div class="foot">
        <button class="btn btn-secondary" data-act="close">Cancel</button>
        <button class="btn btn-primary" data-act="ms-save" data-project-id="${ctx.project}">Add Milestone</button>
      </div>`, (m) => {
      m.querySelectorAll('[data-owner]').forEach((c) => (c.onclick = () => c.classList.toggle('on')));
      m.querySelectorAll('[data-inst]').forEach((c) => (c.onclick = () => c.classList.toggle('on')));
    });
  }

  // Reads the Add / Edit Milestone dialog into the shape milestones.create / .update take. `prefix`
  // is 'ms' for the add dialog and 'mse' for the edit one. Both lists are sent whole, as the chips
  // show them: the chips of an edit dialog include a retired assignee already on the milestone.
  function readMilestoneForm(m, prefix) {
    const val = (id) => m.querySelector(`#${prefix}-${id}`).value;
    const input = {
      name: val('name'), status: val('status'), note: val('note'),
      ownerIds: [...m.querySelectorAll('[data-owner].on')].map((c) => Number(c.dataset.owner)),
      instrumentIds: [...m.querySelectorAll('[data-inst].on')].map((c) => Number(c.dataset.inst))
    };
    return putDate(input, 'dueDate', m.querySelector(`#${prefix}-due`));
  }
  function markMilestoneField(m, prefix) {
    const inputs = { name: 'name', dueDate: 'due', status: 'status', note: 'note' };
    return (error) => { const el = inputs[error.field] && m.querySelector(`#${prefix}-${inputs[error.field]}`); if (el) el.classList.add('is-invalid'); };
  }

  async function msSave() {
    const m = UI.topModal();
    // Bound to whichever project was current when this modal was OPENED, not whatever ctx.project
    // reads now — the route can only have changed away since then if the modal survived navigation,
    // and it can't (hashchange closes every open modal; see onHashChange).
    const projectId = Number(m.querySelector('[data-act="ms-save"]').dataset.projectId) || ctx.project;
    const res = await runCommand('milestones.create', Object.assign({ projectId }, readMilestoneForm(m, 'ms')), { onError: markMilestoneField(m, 'ms') });
    if (!res) return;
    UI.closeDim(m.closest('.modal-dim'));
    UI.toast(res.message);
    refresh();
  }

  // Edit Milestone's Status options: pending / in-progress / done, plus the status the milestone
  // already holds when it is not one of them (older data; blank counts) — selected, so an
  // unrelated save sends it back instead of turning it into "pending".
  function msStatusOptions(current) {
    const stored = current == null ? '' : String(current);
    const known = C.MS_STATUS.includes(stored);
    const extra = known ? '' : `<option value="${esc(stored)}" selected>${esc(stored === '' ? '-- Not Set --' : UI.msStatusLabel(stored))}</option>`;
    return extra + C.MS_STATUS.map((s) => `<option value="${s}" ${s === stored ? 'selected' : ''}>${esc(UI.msStatusLabel(s))}</option>`).join('');
  }

  function editMilestone(id) {
    const m = DB.row('SELECT * FROM milestones WHERE id=?', [id]);
    if (!m) return;
    const currentOwners = DB.rows('SELECT person_id FROM milestone_owners WHERE milestone_id=?', [id]).map((r) => r.person_id);
    const currentInsts = DB.rows('SELECT instrument_id FROM milestone_instruments WHERE milestone_id=?', [id]).map((r) => r.instrument_id);
    // msEditSave rebuilds the owner/instrument rows from whichever chips are rendered, so a
    // retired assignee still needs its chip here — otherwise re-saving this milestone would
    // silently drop whoever has retired since it was set up. Retired records that are NOT
    // already assigned stay out, so they can't be added to anything new.
    const ppl = DB.rows('SELECT id, name, type, organization, is_retired FROM people ORDER BY name')
      .filter((r) => !r.is_retired || currentOwners.includes(r.id));
    const inst = DB.rows('SELECT id, name, is_retired FROM instruments ORDER BY name')
      .filter((r) => !r.is_retired || currentInsts.includes(r.id));

    UI.openModal(`
      <div class="head"><span class="modal-title">${ic('edit')} Edit Milestone</span></div>
      <div class="body"><div class="stack">
        <div class="field"><label>Milestone Title *</label><input class="input" id="mse-name" value="${esc(m.name)}" /></div>
        <div class="grid cols-2">
          <div class="field"><label>Due Date</label><input type="date" class="input" id="mse-due" value="${esc(m.due_date || '')}"${dateStored(m.due_date)} /></div>
          <div class="field"><label>Status</label><select class="input" id="mse-status">${msStatusOptions(m.status)}</select></div>
        </div>
        <div class="field"><label>Notes / Deliverables</label><input class="input" id="mse-note" value="${esc(m.note || '')}" /></div>
        <div class="field"><label>Assign Responsible People</label><div class="chips">${ppl.map((r) => `<span class="chip ${currentOwners.includes(r.id) ? 'on' : ''}" data-owner="${r.id}">${esc(UI.retiredName(r.name, r.is_retired))} (${esc(r.type)}${r.organization ? ' • ' + esc(r.organization) : ''})</span>`).join('')}</div></div>
        <div class="field"><label>Assign Core Instruments</label><div class="chips">${inst.map((r) => `<span class="chip ${currentInsts.includes(r.id) ? 'on' : ''}" data-inst="${r.id}">${esc(UI.retiredName(r.name, r.is_retired))}</span>`).join('')}</div></div>
      </div></div>
      <div class="foot">
        <button class="btn btn-secondary" data-act="close">Cancel</button>
        <button class="btn btn-primary" data-act="ms-edit-save" data-id="${m.id}">Save Milestone</button>
      </div>`, (modalEl) => {
      modalEl.querySelectorAll('[data-owner]').forEach((c) => (c.onclick = () => c.classList.toggle('on')));
      modalEl.querySelectorAll('[data-inst]').forEach((c) => (c.onclick = () => c.classList.toggle('on')));
    });
  }

  async function msEditSave(id) {
    const m = UI.topModal();
    const res = await runCommand('milestones.update', Object.assign({ id: Number(id) }, readMilestoneForm(m, 'mse')), { onError: markMilestoneField(m, 'mse') });
    if (!res) return;
    UI.closeDim(m.closest('.modal-dim'));
    UI.toast(res.message);
    refresh();
  }

  // Direct status chooser — replaces the old pending→in-progress→done click-to-cycle behavior.
  // Same data-act entry point ("toggle-ms-status") from every call site (milestone rows, the
  // dashboard's upcoming/overdue lists, Today's Agenda), so all of them get this for free.
  function openMilestoneStatusPicker(id) {
    const m = DB.row('SELECT id, name, status FROM milestones WHERE id=?', [id]);
    if (!m) return;
    UI.openModal(`
      <div class="head"><span class="modal-title">${ic('target')} ${esc(m.name)}</span></div>
      <div class="body"><div class="stack">
        <div class="faint small mb-8">Set milestone status</div>
        <div class="stack" style="gap:6px">
          ${C.MS_STATUS.includes(m.status) ? '' : `
            <button type="button" class="btn btn-primary ms-status-current" disabled style="justify-content:flex-start;gap:8px">
              ${ic('check')}<span>${esc(m.status ? UI.msStatusLabel(m.status) : 'Not Set')}</span>
            </button>`}
          ${C.MS_STATUS.map((s) => `
            <button type="button" class="btn ${s === m.status ? 'btn-primary' : 'btn-secondary'} ms-status-choice" data-status="${esc(s)}" style="justify-content:flex-start;gap:8px">
              ${s === m.status ? ic('check') : ''}<span>${esc(UI.msStatusLabel(s))}</span>
            </button>`).join('')}
        </div>
      </div></div>
      <div class="foot">
        <button class="btn btn-secondary" data-act="close">Cancel</button>
      </div>`, (modalEl, dim) => {
      modalEl.querySelectorAll('.ms-status-choice').forEach((btn) => {
        btn.onclick = async () => {
          const res = await runCommand('milestones.setStatus', { id: Number(id), status: btn.dataset.status });
          if (!res) return;
          UI.closeDim(dim);
          UI.toast(res.message);
          refresh();
        };
      });
    });
  }

  async function msDel(id) {
    const res = await runCommand('milestones.delete', { id: Number(id) });
    if (!res) return;
    UI.toast(res.message);
    refresh();
  }

  /* ---------------- People CRUD with Labs / Organizations ---------------- */
  // The five identifiers (owner's ruling P10): a person needs at least one, any one will do. The
  // rule is people.create / people.update's; this only draws the boxes. `prefix` is the dialog's id
  // prefix ('p', 'pe', or 'np-p' for the inline form in New Project); `p` the stored person, if any.
  function personIdentifierFields(prefix, p) {
    const v = (k) => esc((p && p[k]) || '');
    return `
      <div class="field">
        <label>Identifiers</label>
        <div class="faint small mb-8">Fill in at least one of these five. They are how two people with the same name are told apart. Avoid an ordinary word as a Work ID or an Other ID: while the assistant cannot see contact details, that word is blanked wherever it appears in what the assistant reads.</div>
        <div class="grid cols-2">
          <div class="field"><label for="${prefix}-email">Email Address</label><input type="email" class="input" id="${prefix}-email" value="${v('email')}" placeholder="jane.doe@university.edu" /></div>
          <div class="field"><label for="${prefix}-mobile">Mobile</label><input type="tel" class="input" id="${prefix}-mobile" value="${v('mobile')}" placeholder="Optional" /></div>
          <div class="field"><label for="${prefix}-workid">Work ID</label><input class="input" id="${prefix}-workid" value="${v('work_id')}" placeholder="Optional" /></div>
          <div class="field"><label for="${prefix}-orcid">ORCID iD</label><input class="input" id="${prefix}-orcid" value="${v('orcid')}" placeholder="0000-0002-1825-0097" /></div>
          <div class="field"><label for="${prefix}-otherid">Other ID</label><input class="input" id="${prefix}-otherid" value="${v('other_id')}" placeholder="Optional" /></div>
        </div>
      </div>`;
  }

  function addPerson(callback = null) {
    _personSavedCallback = callback;

    UI.openModal(`
      <div class="head"><span class="modal-title">${ic('users')} Register Researcher / Staff</span></div>
      <div class="body"><div class="stack">
        <div class="field"><label>Full Name *</label><input class="input" id="p-name" placeholder="e.g. Dr. Jane Doe" /></div>
        <div class="grid cols-2">
          ${vocabField({ category: 'PERSON_TYPES', id: 'p-type', label: 'Position / Role' })}
          ${listPickerField({ id: 'p-org', label: 'Lab / Group / Company', values: orgNames(), modalTitle: 'Lab / Group / Company', category: 'ORG' })}
        </div>
        <div class="grid cols-2">
          ${listPickerField({ id: 'p-dept', label: 'Department', values: deptNames(), modalTitle: 'Department', category: 'DEPT' })}
          <div class="field"><label>Campus</label><input class="input" id="p-campus" placeholder="e.g. Main campus" /></div>
        </div>
        ${personIdentifierFields('p', null)}
        <div class="field"><label>Research Focus Notes</label><input class="input" id="p-note" placeholder="e.g. Single-molecule localization microscopy" /></div>
        <div class="field">
          <label class="row" style="gap:6px;align-items:center"><input type="checkbox" id="p-is-staff" /> Facility Staff (billable by the hour on bookings)</label>
          <div class="faint small mt-8">Ticking this puts them in the "Assign Facility Staff" picker on every booking and bills their hourly rate. Leave researchers and lab members unticked — they go in "Assign People" instead.</div>
        </div>
        <div class="field"><label>Rate ($ per hour, Facility Staff only)</label><input type="number" min="0" step="any" class="input" id="p-rate" placeholder="0" /></div>
      </div></div>
      <div class="foot">
        <button class="btn btn-secondary" data-act="close">Cancel</button>
        <button class="btn btn-primary" data-act="p-save">Save Person</button>
      </div>`);
  }

  // Reads the open Add/Edit Person dialog into the shape people.create / people.update take.
  // `prefix` is 'p' for the add dialog and 'pe' for the edit one — same fields, different ids.
  function readPersonForm(m, prefix) {
    const val = (id) => m.querySelector(`#${prefix}-${id}`).value;
    return {
      name: val('name'), type: val('type'), organization: val('org'), department: val('dept'),
      email: val('email'), mobile: val('mobile'), campus: val('campus'), note: val('note'),
      workId: val('workid'), orcid: val('orcid'), otherId: val('otherid'),
      isStaff: m.querySelector(`#${prefix}-is-staff`).checked,
      rate: Number(val('rate')) || 0
    };
  }
  // The command names the field ('name'); the dialog knows which input that is. A person with no
  // identifier at all is refused as a whole, so all five boxes are marked.
  function markPersonField(m, prefix) {
    const boxes = { name: ['name'], email: ['email'], mobile: ['mobile'], workId: ['workid'], orcid: ['orcid'], otherId: ['otherid'] };
    return (error) => {
      const ids = error.code === 'identifier-required' ? ['email', 'mobile', 'workid', 'orcid', 'otherid'] : (boxes[error.field] || []);
      ids.forEach((id) => { const el = m.querySelector(`#${prefix}-${id}`); if (el) el.classList.add('is-invalid'); });
    };
  }

  async function pSave() {
    // addPerson() can be opened stacked on another modal (e.g. the booking form) — operate on
    // the TOPMOST modal, not the first one in the DOM.
    const m = UI.topModal();
    const res = await runCommand('people.create', readPersonForm(m, 'p'), { onError: markPersonField(m, 'p') });
    if (!res) return;

    UI.closeDim(m.closest('.modal-dim'));
    UI.toast(res.message);

    if (_personSavedCallback) {
      const cb = _personSavedCallback;
      _personSavedCallback = null;
      cb(res.id);
    } else {
      refresh();
    }
  }

  function editPerson(id) {
    const p = DB.row('SELECT * FROM people WHERE id=?', [id]);
    if (!p) return;

    UI.openModal(`
      <div class="head"><span class="modal-title">${ic('edit')} Edit Profile</span></div>
      <div class="body"><div class="stack">
        <div class="field"><label>Full Name *</label><input class="input" id="pe-name" value="${esc(p.name)}" /></div>
        <div class="grid cols-2">
          ${vocabField({ category: 'PERSON_TYPES', id: 'pe-type', label: 'Position / Role', selected: p.type })}
          ${listPickerField({ id: 'pe-org', label: 'Lab / Group / Company', values: orgNames(), selected: p.organization || '', modalTitle: 'Lab / Group / Company', category: 'ORG' })}
        </div>
        <div class="grid cols-2">
          ${listPickerField({ id: 'pe-dept', label: 'Department', values: deptNames(), selected: p.department || '', modalTitle: 'Department', category: 'DEPT' })}
          <div class="field"><label>Campus</label><input class="input" id="pe-campus" value="${esc(p.campus || '')}" placeholder="e.g. Main campus" /></div>
        </div>
        ${personIdentifierFields('pe', p)}
        <div class="field"><label>Research Focus Notes</label><input class="input" id="pe-note" value="${esc(p.note || '')}" /></div>
        <div class="field">
          <label class="row" style="gap:6px;align-items:center"><input type="checkbox" id="pe-is-staff" ${p.is_staff ? 'checked' : ''} /> Facility Staff (billable by the hour on bookings)</label>
          <div class="faint small mt-8">Ticking this puts them in the "Assign Facility Staff" picker on every booking and bills their hourly rate. Leave researchers and lab members unticked — they go in "Assign People" instead.</div>
        </div>
        <div class="field"><label>Rate ($ per hour, Facility Staff only)</label><input type="number" min="0" step="any" class="input" id="pe-rate" value="${esc(p.rate || 0)}" /></div>
      </div></div>
      <div class="foot">
        <button class="btn btn-secondary" data-act="close">Cancel</button>
        <button class="btn btn-primary" data-act="p-edit-save" data-id="${p.id}">Save Changes</button>
      </div>`);
  }

  async function pEditSave(id) {
    const m = UI.topModal();
    const res = await runCommand('people.update', Object.assign({ id: Number(id) }, readPersonForm(m, 'pe')), { onError: markPersonField(m, 'pe') });
    if (!res) return;
    UI.closeDim(m.closest('.modal-dim'));
    UI.toast(res.message);
    refresh();
  }

  /* Retiring, not deleting. Who attended a booking, who owned a milestone and who was PI on a
     project are historical facts; a booking's saved cost snapshot is only auditable while the
     staff line behind it still exists. So a person who leaves is marked retired: every link
     they ever had stays exactly as it is, they are shown as "(Retired)" everywhere they appear,
     and they simply stop being offered when assigning new work. It is reversible.

     The one case where a real delete is offered is a record nothing references at all — a
     typo or a duplicate — where there is no history to protect and no way to tidy up otherwise.
     Which of the two happens, and the explicit child-row cleanup a delete does, is decided in
     the people.retire command (js/commands-people.js); this only asks and reports. */
  async function retirePerson(id) {
    const res = await runCommand('people.retire', { id: Number(id) });
    if (!res) return;
    UI.toast(res.message);
    refresh();
  }

  async function restorePerson(id) {
    const res = await runCommand('people.restore', { id: Number(id) });
    if (!res) return;
    UI.toast(res.message);
    refresh();
  }

  /* ---------------- Instrument Training CRUD (#47 Person Profile) ----------------
     Same "selectable = not retired OR already selected here" rule (CLAUDE.md) applies to both
     the Instrument and Trainer pickers below — a retired instrument/trainer already on the
     record being edited stays in the list (so its badge still renders) but drops out for a new
     pick. Trainer excludes the trainee themselves (id<>pid) — a person can't train themselves. */
  function openTrainingModal(trainingId, personId) {
    const cur = trainingId ? DB.row('SELECT * FROM person_instrument_training WHERE id=?', [trainingId]) : null;
    const pid = cur ? cur.person_id : Number(personId);
    const instruments = DB.rows('SELECT id, name, is_retired FROM instruments WHERE is_retired=0 OR id=? ORDER BY name', [cur ? cur.instrument_id : -1]);
    const trainers = DB.rows('SELECT id, name, is_retired, is_staff FROM people WHERE (is_retired=0 OR id=?) AND id<>? ORDER BY is_staff DESC, name', [cur ? cur.trainer_id : -1, pid]);

    UI.openModal(`
      <div class="head"><span class="modal-title">${ic('cpu')} ${cur ? 'Edit Training Record' : 'Add Training Record'}</span></div>
      <div class="body"><div class="stack">
        <div class="field"><label>Instrument *</label>
          <select class="input" id="tr-instrument">
            <option value="">-- Select Instrument --</option>
            ${instruments.map((i) => `<option value="${i.id}" ${cur && cur.instrument_id === i.id ? 'selected' : ''}>${esc(UI.retiredName(i.name, i.is_retired))}</option>`).join('')}
          </select>
        </div>
        <div class="grid cols-2">
          <div class="field"><label>Level</label>
            <select class="input" id="tr-level">
              ${(cur && cur.level && !C.TRAINING_LEVELS.includes(cur.level) ? C.TRAINING_LEVELS.concat([cur.level]) : C.TRAINING_LEVELS).map((lv) => `<option value="${esc(lv)}" ${(cur ? cur.level : 'Regular') === lv ? 'selected' : ''}>${esc(lv)}</option>`).join('')}
            </select>
          </div>
          <div class="field"><label>Trained On *</label><input type="date" class="input" id="tr-trained-on" value="${cur ? esc(cur.trained_on) : UI.today()}"${cur ? dateStored(cur.trained_on) : ''} /></div>
        </div>
        <div class="field"><label>Trainer</label>
          <select class="input" id="tr-trainer">
            <option value="">-- None --</option>
            ${trainers.map((t) => `<option value="${t.id}" ${cur && cur.trainer_id === t.id ? 'selected' : ''}>${esc(UI.retiredName(t.name, t.is_retired))}</option>`).join('')}
          </select>
        </div>
        <div class="field">
          <label>Expires On</label>
          <input type="date" class="input" id="tr-expires-on" value="${cur && cur.expires_on ? esc(cur.expires_on) : ''}"${cur ? dateStored(cur.expires_on) : ''} />
          <div class="faint small mt-8">Leave blank if the training does not expire.</div>
        </div>
        <div class="field"><label>Note</label><input class="input" id="tr-note" value="${cur ? esc(cur.note || '') : ''}" /></div>
      </div></div>
      <div class="foot">
        <button class="btn btn-secondary" data-act="close">Cancel</button>
        <button class="btn btn-primary" data-act="training-save" data-id="${cur ? cur.id : ''}" data-person-id="${esc(pid)}">Save Training</button>
      </div>`);
  }

  // The rules (instrument required, a date, expiry order, trainer not the trainee, retired
  // records) live in training.create / training.update (js/commands-instruments.js); this reads
  // the dialog, hands it over and reports. The trainee is fixed when a record is created and
  // cannot change afterwards, so only create is sent a personId.
  async function trainingSave(id, personId) {
    const m = UI.topModal();
    const v = (sel) => m.querySelector(sel).value;
    const input = {
      // "Nothing chosen" goes as 0: instrumentId is a required integer (null fails the schema before
      // the command can say "Choose an instrument"), and the command treats 0 as not chosen.
      instrumentId: Number(v('#tr-instrument')) || 0,
      level: v('#tr-level'),
      trainerId: Number(v('#tr-trainer')) || null,
      note: v('#tr-note')
    };
    putDate(input, 'trainedOn', m.querySelector('#tr-trained-on'));
    putDate(input, 'expiresOn', m.querySelector('#tr-expires-on'));
    const marks = { instrumentId: '#tr-instrument', trainedOn: '#tr-trained-on', expiresOn: '#tr-expires-on', trainerId: '#tr-trainer' };
    const res = await runCommand(
      id ? 'training.update' : 'training.create',
      id ? Object.assign({ id: Number(id) }, input) : Object.assign({ personId: Number(personId) }, input),
      { onError: (error) => { const el = marks[error.field] && m.querySelector(marks[error.field]); if (el) el.classList.add('is-invalid'); } }
    );
    if (!res) return;
    UI.closeDim(m.closest('.modal-dim'));
    UI.toast(res.message);
    refresh();
  }

  async function removeTraining(id) {
    const res = await runCommand('training.delete', { id: Number(id) });
    if (!res) return;
    UI.toast(res.message);
    refresh();
  }

  /* ---------------- Instruments CRUD ---------------- */
  function addInstrument() {
    UI.openModal(`
      <div class="head"><span class="modal-title">${ic('cpu')} Add Core Instrument</span></div>
      <div class="body"><div class="stack">
        <div class="field"><label>Instrument Name *</label><input class="input" id="i-name" placeholder="e.g. Zeiss LSM 980 with Airyscan 2" /></div>
        ${vocabField({ category: 'MODALITY', id: 'i-kind', label: 'Modality / Technique' })}
        <div class="field"><label>Operational Status</label><select class="input" id="i-status">${C.INSTRUMENT_STATUS.map((s) => `<option value="${s}">${s}</option>`).join('')}</select></div>
        <div class="grid cols-2">
          <div class="field"><label>Location</label><input class="input" id="i-location" placeholder="e.g. Room 204" /></div>
          <div class="field"><label>Configuration Notes</label><input class="input" id="i-note" placeholder="e.g. 405/488/561/633nm lasers" /></div>
        </div>
        <div class="grid cols-2">
          <div class="field"><label>Cost</label><input type="number" min="0" step="any" class="input" id="i-cost" placeholder="0" /></div>
          ${vocabField({ category: 'UNIT', id: 'i-cost-unit', label: 'Billed per', selected: 'time', placeholder: '-- Select Unit --' })}
        </div>
        <div class="field"><label>Booking Constraints</label>
          <div class="grid cols-4">
            <div class="field"><label class="small">Min Duration (mins)</label><input type="number" min="0" step="1" class="input" id="i-min-duration" placeholder="0" data-tooltip="0 = no minimum" /></div>
            <div class="field"><label class="small">Max Duration (mins)</label><input type="number" min="0" step="1" class="input" id="i-max-duration" placeholder="0" data-tooltip="0 = no maximum" /></div>
            <div class="field"><label class="small">Min Gap (mins)</label><input type="number" min="0" step="1" class="input" id="i-min-gap" placeholder="0" data-tooltip="Minimum gap required before/after another booking on this instrument. 0 = no minimum" /></div>
            <div class="field"><label class="small">Min Notice (hours)</label><input type="number" min="0" step="any" class="input" id="i-min-notice" placeholder="0" data-tooltip="Minimum advance notice required before a booking's start time. 0 = no minimum" /></div>
          </div>
        </div>
        ${tokenPickerField('supervisor', 'Supervising Staff', '+ Add staff…')}
      </div></div>
      <div class="foot">
        <button class="btn btn-secondary" data-act="close">Cancel</button>
        <button class="btn btn-primary" data-act="i-save">Save Instrument</button>
      </div>`, (m) => {
      mountTokenPicker(m, 'supervisor', instSupervisorItems());
    });
  }

  // Reads the open Add/Edit Instrument dialog into the shape instruments.create / .update take.
  // `prefix` is 'i' for the add dialog and 'ie' for the edit one — same fields, different ids.
  function readInstrumentForm(m, prefix) {
    const val = (id) => m.querySelector(`#${prefix}-${id}`).value;
    return {
      name: val('name'), kind: val('kind'), status: val('status'), location: val('location'), note: val('note'),
      cost: Number(val('cost')), costUnit: val('cost-unit'),
      minDurationMins: Number(val('min-duration')), maxDurationMins: Number(val('max-duration')),
      minGapMins: Number(val('min-gap')), minNoticeHours: Number(val('min-notice')),
      supervisorIds: readTokenIds(m, 'supervisor')
    };
  }
  // The command names the field; the dialog knows which input that is.
  function markInstrumentField(m, prefix) {
    const inputs = { name: 'name', kind: 'kind', status: 'status', cost: 'cost', costUnit: 'cost-unit', minDurationMins: 'min-duration', maxDurationMins: 'max-duration', minGapMins: 'min-gap', minNoticeHours: 'min-notice' };
    return (error) => { const el = inputs[error.field] && m.querySelector(`#${prefix}-${inputs[error.field]}`); if (el) el.classList.add('is-invalid'); };
  }

  async function iSave() {
    const m = UI.topModal();
    const res = await runCommand('instruments.create', readInstrumentForm(m, 'i'), { onError: markInstrumentField(m, 'i') });
    if (!res) return;
    UI.closeDim(m.closest('.modal-dim'));
    UI.toast(res.message);
    refresh();
  }

  // Per-tier rate override table (roadmap 2.2). Editing an instrument at all needs Admin Mode
  // (ruling A1), so the table is always in the form. "selectable" here isn't a
  // picker rule (there's no join row to silently drop) — but a tier this instrument already has an
  // override for stays listed even if it's since been retired, same union-with-current reasoning,
  // so a retired tier's saved rate is still visible (and still an explicit blank-to-clear away from
  // reverting to the plain Cost above) rather than just vanishing from the form.
  function instrumentTierRatesHtml(inst) {
    const overrides = DB.listInstrumentTierRates(inst.id);
    const overrideMap = {};
    overrides.forEach((o) => { overrideMap[o.tier_id] = o.cost; });
    const overrideIds = Object.keys(overrideMap).map(Number);
    const extraClause = overrideIds.length ? ` OR id IN (${overrideIds.map(() => '?').join(',')})` : '';
    const tiers = DB.rows(`SELECT id, name, is_retired FROM pricing_tiers WHERE is_retired=0${extraClause} ORDER BY is_retired, name`, overrideIds);
    if (!tiers.length) return '';
    return `
    <div class="field mt-8">
      <label>Per-Tier Rate Overrides <span class="faint">(admin — blank uses the Cost above for that tier)</span></label>
      ${tiers.map((t) => `
        <div class="row mb-8" style="gap:8px;align-items:center">
          <span class="grow small">${esc(UI.retiredName(t.name, t.is_retired))}</span>
          <input type="number" min="0" step="any" class="input tier-rate-input" data-tier-id="${t.id}"
            value="${esc(overrideMap[t.id] != null ? overrideMap[t.id] : '')}" placeholder="Default: ${esc(inst.cost || 0)}" style="width:130px" />
        </div>`).join('')}
    </div>`;
  }

  // The four built-in statuses, plus the one this instrument already holds if it is not among
  // them (older data). Without that option the select would silently show the first status, and
  // saving any other field would overwrite the stored one — the same reason vocabField keeps a
  // record's current value in its list.
  function instrumentStatusOptions(current) {
    const list = C.INSTRUMENT_STATUS.slice();
    if (current && !list.includes(current)) list.push(current);
    return list.map((s) => `<option value="${esc(s)}" ${s === current ? 'selected' : ''}>${esc(UI.visibleText(s))}</option>`).join('');
  }

  function editInstrument(id) {
    const inst = DB.row('SELECT * FROM instruments WHERE id=?', [id]);
    if (!inst) return;
    const currentSupervisors = DB.rows('SELECT person_id FROM instrument_staff WHERE instrument_id=?', [id]).map((r) => r.person_id);

    UI.openModal(`
      <div class="head"><span class="modal-title">${ic('edit')} Edit Instrument</span></div>
      <div class="body"><div class="stack">
        <div class="field"><label>Instrument Name *</label><input class="input" id="ie-name" value="${esc(inst.name)}" /></div>
        ${vocabField({ category: 'MODALITY', id: 'ie-kind', label: 'Modality / Technique', selected: inst.kind })}
        <div class="field"><label>Operational Status</label><select class="input" id="ie-status">${instrumentStatusOptions(inst.status)}</select></div>
        <div class="grid cols-2">
          <div class="field"><label>Location</label><input class="input" id="ie-location" value="${esc(inst.location || '')}" /></div>
          <div class="field"><label>Configuration Notes</label><input class="input" id="ie-note" value="${esc(inst.note || '')}" /></div>
        </div>
        <div class="grid cols-2">
          <div class="field"><label>Cost</label><input type="number" min="0" step="any" class="input" id="ie-cost" value="${esc(inst.cost || 0)}" /></div>
          ${vocabField({ category: 'UNIT', id: 'ie-cost-unit', label: 'Billed per', selected: inst.cost_unit || 'time', placeholder: '-- Select Unit --' })}
        </div>
        <div class="field"><label>Booking Constraints</label>
          <div class="grid cols-4">
            <div class="field"><label class="small">Min Duration (mins)</label><input type="number" min="0" step="1" class="input" id="ie-min-duration" value="${esc(inst.min_duration_mins || 0)}" data-tooltip="0 = no minimum" /></div>
            <div class="field"><label class="small">Max Duration (mins)</label><input type="number" min="0" step="1" class="input" id="ie-max-duration" value="${esc(inst.max_duration_mins || 0)}" data-tooltip="0 = no maximum" /></div>
            <div class="field"><label class="small">Min Gap (mins)</label><input type="number" min="0" step="1" class="input" id="ie-min-gap" value="${esc(inst.min_gap_mins || 0)}" data-tooltip="Minimum gap required before/after another booking on this instrument. 0 = no minimum" /></div>
            <div class="field"><label class="small">Min Notice (hours)</label><input type="number" min="0" step="any" class="input" id="ie-min-notice" value="${esc(inst.min_notice_hours || 0)}" data-tooltip="Minimum advance notice required before a booking's start time. 0 = no minimum" /></div>
          </div>
        </div>
        ${tokenPickerField('supervisor', 'Supervising Staff', '+ Add staff…')}
        ${instrumentTierRatesHtml(inst)}
      </div></div>
      <div class="foot">
        <button class="btn btn-secondary" data-act="close">Cancel</button>
        <button class="btn btn-primary" data-act="i-edit-save" data-id="${inst.id}">Save Changes</button>
      </div>`, (m) => {
      mountTokenPicker(m, 'supervisor', instSupervisorItems(currentSupervisors));
      m.querySelector('.token-picker[data-kind="supervisor"]')._setSelected(currentSupervisors);
    });
  }

  async function iEditSave(id) {
    const m = UI.topModal();
    const input = Object.assign({ id: Number(id) }, readInstrumentForm(m, 'ie'));
    // The override rows exist only in Admin Mode; a form that never showed them must not be read
    // as "no overrides", so tierRates is sent only when the inputs are there.
    const tierInputs = Array.from(m.querySelectorAll('.tier-rate-input'));
    if (tierInputs.length) {
      input.tierRates = tierInputs.map((inp) => {
        const v = inp.value.trim();
        return { tierId: Number(inp.dataset.tierId), rate: v === '' ? null : Number(v) };
      });
    }
    const markField = markInstrumentField(m, 'ie');
    const res = await runCommand('instruments.update', input, {
      onError: (error) => {
        const t = /^tierRates\[(\d+)\]/.exec(error.field || '');
        if (t && tierInputs[Number(t[1])]) tierInputs[Number(t[1])].classList.add('is-invalid');
        else markField(error);
      }
    });
    if (!res) return;
    UI.closeDim(m.closest('.modal-dim'));
    UI.toast(res.message);
    refresh();
  }

  /* Same reasoning as retirePerson above: a decommissioned instrument stays on every booking and
     milestone that actually used it, so past sessions and their cost snapshots remain auditable.
     Whether it is retired or (when nothing refers to it) deleted is decided in instruments.retire
     (js/commands-instruments.js), which also words the confirmation. */
  async function retireInstrument(id) {
    const res = await runCommand('instruments.retire', { id: Number(id) });
    if (!res) return;
    UI.toast(res.message);
    refresh();
  }

  async function restoreInstrument(id) {
    const res = await runCommand('instruments.restore', { id: Number(id) });
    if (!res) return;
    UI.toast(res.message);
    refresh();
  }

  /* ---------------- Collaborators Linking ---------------- */
  function addProjectPerson() {
    const assigned = DB.rows('SELECT person_id FROM project_people WHERE project_id=?', [ctx.project]).map((r) => r.person_id);
    const available = DB.rows('SELECT id, name, type, organization FROM people WHERE is_retired=0 ORDER BY name').filter((p) => !assigned.includes(p.id));

    UI.openModal(`
      <div class="head"><span class="modal-title">${ic('users')} Add Team Member</span></div>
      <div class="body"><div class="stack">
        <div class="field">
          <div class="row" style="justify-content:space-between;align-items:center;margin-bottom:2px">
            <label style="margin-bottom:0">Select Person *</label>
            <button type="button" class="btn btn-secondary btn-sm" data-act="app-add-person"${gateTip('register a new person', 'Register new researcher or staff')} style="padding:2px 7px;font-size:11px">
              ${ic('plus')} New Person
            </button>
          </div>
          <select class="input" id="app-person-id">
            ${available.length ? available.map((p) => `<option value="${p.id}">${esc(p.name)} (${esc(p.type)}${p.organization ? ' • ' + esc(p.organization) : ''})</option>`).join('') : '<option value="">-- No available unregistered people --</option>'}
          </select>
        </div>
        ${vocabField({ category: 'ROLE', id: 'app-person-role', label: 'Role on Project', placeholder: '-- Select Role --' })}
      </div></div>
      <div class="foot">
        <button class="btn btn-secondary" data-act="close">Cancel</button>
        <button class="btn btn-primary" data-act="app-person-save" data-project-id="${ctx.project}" ${!available.length ? 'disabled' : ''}>Add Member</button>
      </div>`, (m) => {
      // The PI is set in Edit Project, never handed out as a team role (projects.addMember refuses
      // it), so this dialog does not offer it. Only this dialog's list: the term stays in the Role
      // vocabulary.
      const pi = m.querySelector('#app-person-role option[value="Principal Investigator"]');
      if (pi) pi.remove();
    });
  }

  // "New Person" inside Add Team Member: register someone, then come back to THIS dialog with
  // them in the list and chosen. The role already picked is left alone, and nothing else opens.
  function addProjectPersonRegister() {
    const form = UI.topModal();
    addPerson((newPersonId) => {
      const sel = injectPersonOption(form, '#app-person-id', newPersonId);
      const save = sel && form.querySelector('[data-act="app-person-save"]');
      if (save) save.disabled = false;
    });
  }

  async function appPersonSave() {
    const m = UI.topModal();
    // Bound to the project this modal was opened for, not whatever ctx.project reads now.
    const projectId = Number(m.querySelector('[data-act="app-person-save"]').dataset.projectId) || ctx.project;
    const input = { projectId, role: m.querySelector('#app-person-role').value };
    // No choice is left out rather than sent as 0: the command words that refusal itself.
    const personId = Number(m.querySelector('#app-person-id').value);
    if (personId) input.personId = personId;
    const res = await runCommand('projects.addMember', input, {
      onError: (error) => {
        const el = { personId: '#app-person-id', role: '#app-person-role' }[error.field];
        if (el && m.querySelector(el)) m.querySelector(el).classList.add('is-invalid');
      }
    });
    if (!res) return;
    UI.closeDim(m.closest('.modal-dim'));
    UI.toast(res.message);
    refresh();
  }

  async function removeProjectPerson(personId) {
    const res = await runCommand('projects.removeMember', { projectId: ctx.project, personId: Number(personId) });
    if (!res) return;
    UI.toast(res.message);
    refresh();
  }

  function addProjectInstrument() {
    const assigned = DB.rows('SELECT instrument_id FROM project_instruments WHERE project_id=?', [ctx.project]).map((r) => r.instrument_id);
    const available = DB.rows('SELECT id, name, kind, status FROM instruments WHERE is_retired=0 ORDER BY name').filter((i) => !assigned.includes(i.id));

    if (!available.length) {
      UI.toast('All facility instruments are already assigned.', 'warning');
      return;
    }

    UI.openModal(`
      <div class="head"><span class="modal-title">${ic('cpu')} Assign Core Instrument</span></div>
      <div class="body"><div class="stack">
        <div class="field">
          <label>Select Instrument *</label>
          <select class="input" id="app-inst-id">
            ${available.map((i) => `<option value="${i.id}">${esc(i.name)} (${esc(i.kind || 'Instrument')} - ${esc(i.status)})</option>`).join('')}
          </select>
        </div>
      </div></div>
      <div class="foot">
        <button class="btn btn-secondary" data-act="close">Cancel</button>
        <button class="btn btn-primary" data-act="app-inst-save" data-project-id="${ctx.project}">Assign Instrument</button>
      </div>`);
  }

  async function appInstSave() {
    const m = UI.topModal();
    // Bound to the project this modal was opened for, not whatever ctx.project reads now.
    const projectId = Number(m.querySelector('[data-act="app-inst-save"]').dataset.projectId) || ctx.project;
    const res = await runCommand('projects.addInstrument', { projectId, instrumentId: Number(m.querySelector('#app-inst-id').value) });
    if (!res) return;
    UI.closeDim(m.closest('.modal-dim'));
    UI.toast(res.message);
    refresh();
  }

  async function removeProjectInstrument(instId) {
    const res = await runCommand('projects.removeInstrument', { projectId: ctx.project, instrumentId: Number(instId) });
    if (!res) return;
    UI.toast(res.message);
    refresh();
  }

  /* ---------------- Bookings (Meetings) CRUD — any date, any object, optional project ---------------- */

  // Group/Lab selector: filters the Assign People picker down to one lab (institute-scale
  // relief from an every-person dropdown) and drives the standing group discount. "-- All
  // groups --" clears the filter and, with it, any group discount.
  //
  // The options are Commands.knownLabs() — the very list bookings.create / bookings.update accept
  // — so the select never offers a lab a save would refuse. On an edit, a lab the booking already
  // holds that is no longer on that list is added as an option too (as vocabField does for a
  // record's current value): without it the select would read '' and a notes-only save would
  // blank the booking's lab and re-price it (B4).
  function groupSelectField(id, selected) {
    const labs = Commands.knownLabs();
    if (selected && !labs.includes(selected)) labs.push(selected);
    // The lab the booking holds is MARKED (`data-stored`) and selected by that mark: an HTML attribute cannot carry every text a lab
    // may be stored as (the parser turns a carriage return into a line feed and a NUL into U+FFFD), so a box that is matched by text
    // would find no option, leave nothing selected and send a blank lab. `labsFixed` gives every option its exact text once the dialog is open.
    return `<div class="field">
      <label>Group / Lab</label>
      <select class="input" id="${id}">
        <option value="">-- All Groups --</option>
        ${labs.map((o, i) => `<option value="${esc(o)}" data-i="${i}"${o === selected ? ' data-stored selected' : ''}>${esc(UI.visibleText(o, { edges: true }))}</option>`).join('')}
      </select>
    </div>`;
  }
  /* Gives each option of a Group / Lab select the exact text of its lab (the HTML parser may have changed it: see groupSelectField), and
     remembers the lab the booking holds: `selected` is what groupSelectField was given, and `m._bom.storedLab` is what readBookingForm
     sends while the marked option is still the chosen one. */
  function labsFixed(m, groupEl, selected) {
    if (!groupEl) return;
    const labs = Commands.knownLabs();
    if (selected && !labs.includes(selected)) labs.push(selected);
    groupEl.querySelectorAll('option[data-i]').forEach((o) => { const t = labs[Number(o.dataset.i)]; if (t !== undefined) o.value = t; });
    m._bom.storedLab = selected || '';
  }
  // Chooses the lab `org` in a Group / Lab select: the marked (stored) option when `org` is the lab the booking holds, else the option of that exact text.
  function selectLab(m, groupEl, org) {
    if (!groupEl) return;
    org = org || '';
    const marked = groupEl.querySelector('option[data-stored]');
    if (marked && org === m._bom.storedLab) { marked.selected = true; return; }
    groupEl.value = org;
  }
  // What the box sends: the stored lab itself, verbatim, while the marked option is the chosen one; otherwise the chosen option's text.
  function labSent(m, groupEl) {
    if (!groupEl) return '';
    const o = groupEl.selectedOptions && groupEl.selectedOptions[0];
    if (o && o.hasAttribute('data-stored') && typeof m._bom.storedLab === 'string') return m._bom.storedLab;
    return groupEl.value || '';
  }

  /* People / instrument options for the booking token-pickers.
     `meta` shows next to the dropdown option; `tip` is the hover tooltip
     (person → role, instrument → modality). */
  function bkPeopleItems() {
    return DB.rows('SELECT id, name, type, organization, department, is_retired FROM people ORDER BY name')
      .map((r) => ({
        id: r.id,
        // Retired people stay in the item list so an existing booking still renders their badge
        // (dropping it would silently rewrite who attended on the next save); `retired` keeps
        // them out of the dropdown, so they can't be added to anything new.
        retired: !!r.is_retired,
        name: UI.retiredName(r.name, r.is_retired),
        org: r.organization || '', // discrete field for the Group/Lab filter — `meta` below is just for display
        meta: [r.organization, r.department].filter(Boolean).join(' · ') || r.type || '',
        tip: r.type || 'Person'
      }));
  }
  function bkInstItems() {
    return DB.rows('SELECT id, name, kind, is_retired FROM instruments ORDER BY name')
      .map((r) => ({
        id: r.id, retired: !!r.is_retired, name: UI.retiredName(r.name, r.is_retired),
        meta: r.kind || '', tip: r.kind || 'Instrument'
      }));
  }
  // Facility Staff are the billable-by-the-hour assignees (people.is_staff=1) — a separate
  // picker from the plain "Assign People" attendee list above, which is never billed.
  //
  // `assignedIds` (the ids already in `meeting_staff` for the booking being edited, omitted for
  // a new booking) are unioned into the query so someone who has since had Facility Staff
  // UNTICKED still shows up here with their existing badge intact. Without this, the next save
  // of that booking would rebuild `meeting_staff` from whatever the picker currently renders (see
  // bookingSave/bookingEditSave) and silently delete them — losing the record of who actually
  // ran the session. This mirrors CLAUDE.md's "selectable = not retired OR already selected"
  // rule, and reuses the exact mechanism mountTokenPicker already has for retired people: setting
  // `retired: true` hides an item from the "add new" dropdown (see the `!it.retired` filter in
  // mountTokenPicker's render()) without touching an already-selected badge.
  function bkStaffItems(assignedIds) {
    const extraIds = [...new Set((assignedIds || []).map(Number).filter((n) => Number.isFinite(n)))];
    const extraClause = extraIds.length ? ` OR id IN (${extraIds.map(() => '?').join(',')})` : '';
    const rows = DB.rows(
      `SELECT id, name, rate, organization, department, is_retired, is_staff FROM people WHERE is_staff=1${extraClause} ORDER BY name`,
      extraIds
    );
    return rows.map((r) => ({
      id: r.id,
      // Hidden from the dropdown (but not the badge list) if actually retired OR no longer
      // ticked as Facility Staff — either way, not offered for a NEW assignment.
      retired: !!r.is_retired || !r.is_staff,
      name: UI.retiredName(r.name, r.is_retired), rate: r.rate || 0,
      org: r.organization || '', // discrete field for the Group/Lab filter — `meta` below is just for display
      meta: [r.organization, r.department].filter(Boolean).join(' · '),
      tip: (r.is_staff ? 'Facility Staff — ' : 'No longer Facility Staff — ') + fmtMoney(r.rate || 0) + '/hr'
    }));
  }

  // Same shape/rule as bkStaffItems above, for the instrument "Supervising Staff" picker:
  // selectable = Facility Staff OR already assigned as a supervisor here. A supervisor who has
  // since retired (or been unticked as Facility Staff) keeps their badge on this instrument's
  // picker but drops out of the "add new" dropdown — iEditSave rebuilds instrument_staff from
  // whatever the picker renders, so losing the badge here would silently un-supervise them.
  function instSupervisorItems(assignedIds) {
    const extraIds = [...new Set((assignedIds || []).map(Number).filter((n) => Number.isFinite(n)))];
    const extraClause = extraIds.length ? ` OR id IN (${extraIds.map(() => '?').join(',')})` : '';
    const rows = DB.rows(
      `SELECT id, name, organization, department, is_retired, is_staff FROM people WHERE is_staff=1${extraClause} ORDER BY name`,
      extraIds
    );
    return rows.map((r) => ({
      id: r.id,
      retired: !!r.is_retired || !r.is_staff,
      name: UI.retiredName(r.name, r.is_retired),
      meta: [r.organization, r.department].filter(Boolean).join(' · '),
      tip: r.is_staff ? 'Facility Staff' : 'No longer Facility Staff'
    }));
  }

  // Delegates to the single shared implementation (ui.js) so the booking modal and Reports can
  // never disagree about money (CLAUDE.md: "exactly one copy"). Kept as a local wrapper so the
  // ~20 existing call sites in this file don't all need renaming to UI.fmtMoney. Note this
  // changes displayed output from e.g. $1250.00 to $1,250.00 (thousands separators) — intended.
  function fmtMoney(n) {
    return UI.fmtMoney(n);
  }

  // Every rate/cost/quantity/duration form field carries a `min="0"` HTML hint, but nothing
  // actually enforced it — `Number(x) || 0` lets a typed "-5" straight through to every saver
  // (CLAUDE.md/review M7). Reject with a toast naming the field instead of silently clamping, so
  // whoever typed it sees why nothing saved rather than watching their number change on its own.
  // computeBookingBOM clamps defensively too (belt-and-suspenders for any input that reaches it
  // some other way), but a form should never rely on that — it should refuse to save at all.
  function rejectNegative(value, label) {
    if (Number(value) < 0) { UI.toast(`${label} cannot be negative`, 'error'); return true; }
    return false;
  }
  function rejectOutOfPercentRange(value, label) {
    const n = Number(value);
    if (n < 0 || n > 100) { UI.toast(`${label} must be between 0 and 100`, 'error'); return true; }
    return false;
  }


  function tokenPickerField(kind, label, addLabel) {
    return `<div class="field"><label>${label}</label>
      <div class="token-picker" data-kind="${kind}" data-add="${esc(addLabel)}">
        <div class="token-list"></div>
        <input type="text" class="input token-search" placeholder="Type to filter…" aria-label="Filter the ${esc(label)} list by name or lab" autocomplete="off" hidden />
        <select class="input token-select"></select>
      </div></div>`;
  }
  function rteField(id) {
    return `<div class="field"><label>Notes</label>
      <div class="rte">
        <div class="rte-toolbar">
          <button type="button" class="rte-btn" data-cmd="insertUnorderedList" title="Bullet list">&bull;</button>
        </div>
        <div class="rte-editor input" id="${id}" contenteditable="true" data-placeholder="Short notes, bullet points, action context…"></div>
      </div></div>`;
  }

  // Transient "you can't do that yet" hint: a rounded toast-like box anchored next to the
  // control that blocked the click, auto-dismissed a moment later. Used when the Assign
  // People dropdown is locked pending a Group/Lab pick.
  let lockHintTimer = null;
  function showLockHint(anchor, text) {
    let hint = document.querySelector('.lock-hint');
    if (!hint) {
      hint = document.createElement('div');
      hint.className = 'lock-hint';
      document.body.appendChild(hint);
    }
    const r = anchor.getBoundingClientRect();
    hint.textContent = text;
    hint.style.left = (r.right + 8) + 'px';
    hint.style.top = (r.top + r.height / 2) + 'px';
    hint.classList.add('show');
    clearTimeout(lockHintTimer);
    lockHintTimer = setTimeout(() => hint.classList.remove('show'), 1600);
  }

  // Same question as UI.confirmModal, plus a persistent "Don't ask me again" checkbox — built
  // directly on UI.openModal (rather than through confirmModal) so the checkbox can be read from
  // the modal DOM synchronously, before the dim is closed and the promise resolves.
  function confirmSingleInstrumentLock() {
    return new Promise((resolve) => {
      const m = UI.openModal(`
        <div class="head"><span class="t" style="font-weight:600">Single Instrument Booking?</span></div>
        <div class="body">
          <p class="mt-0 mb-8">Is only one instrument needed for this booking? If yes, you won’t be able to add another instrument until you remove this one.</p>
          <label class="row" style="cursor:pointer;gap:8px">
            <input type="checkbox" id="skip-single-inst-prompt" />
            <span class="small">Don't ask me again</span>
          </label>
        </div>
        <div class="foot">
          <button class="btn btn-secondary" data-act="no">No</button>
          <button class="btn btn-primary" data-act="yes">Yes</button>
        </div>`, null, () => resolve(false));
      const dim = m.closest('.modal-dim');
      const finish = (result) => {
        if (m.querySelector('#skip-single-inst-prompt').checked) UI.storage.setItem('skip-single-instrument-prompt', '1');
        UI.closeDim(dim);
        resolve(result);
      };
      m.querySelector('[data-act="no"]').onclick = () => finish(false);
      m.querySelector('[data-act="yes"]').onclick = () => finish(true);
    });
  }

  /* Token-picker: <select> of not-yet-picked items + accumulating removable badges.
     Source of truth is the badge DOM; `wrap._setSelected(ids)` seeds it (edit mode).

     Instrument precheck: the first time the user (not `_setSelected` seeding an edit modal)
     picks an instrument, we ask whether the booking only needs that one. Answering yes "locks"
     the picker — the dropdown is disabled so no further instrument can be added — until the
     user removes that instrument badge, which unlocks it again. Skipped entirely (dropdown stays
     enabled, as if answered "No") once the user has opted out via the modal's checkbox or the
     matching Settings → Preferences toggle. */
  function mountTokenPicker(m, kind, items, onChange) {
    const wrap = m.querySelector(`.token-picker[data-kind="${kind}"]`);
    if (!wrap) return;
    const list = wrap.querySelector('.token-list');
    const sel = wrap.querySelector('.token-select');
    const search = wrap.querySelector('.token-search');
    const addLabel = wrap.dataset.add || '+ Add…';
    const byId = new Map(items.map((it) => [String(it.id), it]));
    const selected = new Set();
    let locked = false, lockMsg = '';
    let filterFn = null; // narrows the dropdown only — an already-picked badge never disappears
    let singleInstrumentLock = false; // 'inst' picker only — set once the user confirms one instrument is enough
    let searchTerm = ''; // type-to-search text, ANDed with filterFn — narrows the dropdown only
    let lastNotifiedSelection = null; // last selection signature onChange fired for (null ⇒ fire on first render)
    let disabled = false; // `_setDisabled(true)`: badges shown, nothing can be added or removed
    // Always shown: the box is harmless even on a short list (a few extra pixels), and any
    // fixed item-count threshold ends up hiding it on real data — the shipped demo dataset's
    // own People/Instruments/Staff pickers all sit at or under 8 items, which a `> 8` gate
    // would hide entirely. Simpler and correct: no gating.
    if (search) search.hidden = false;

    function render() {
      list.innerHTML = [...selected].map((id) => {
        const it = byId.get(id);
        if (!it) return '';
        return `<span class="token" data-id="${id}" data-tooltip="${esc(it.tip)}">` +
          (disabled ? '' : `<button type="button" class="token-x" aria-label="Remove ${esc(it.name)}">&times;</button>`) + `${esc(it.name)}</span>`;
      }).join('');
      // Retired people/instruments stay in `items` (so an existing badge still renders and
      // survives the next save) but are never offered for a new assignment.
      let avail = items.filter((it) => !selected.has(String(it.id)) && !it.retired);
      if (filterFn) avail = avail.filter(filterFn);
      if (searchTerm) {
        const t = searchTerm.toLowerCase();
        avail = avail.filter((it) => (it.name || '').toLowerCase().includes(t) || (it.meta || '').toLowerCase().includes(t));
      }
      sel.innerHTML = `<option value="">${esc(singleInstrumentLock ? 'Remove the instrument above to add another' : addLabel)}</option>` +
        avail.map((it) => `<option value="${it.id}">${esc(it.name)}${it.meta ? ' — ' + esc(it.meta) : ''}</option>`).join('');
      sel.value = '';
      sel.disabled = singleInstrumentLock || disabled;
      if (search) search.disabled = disabled;
      // Cost-relevant pickers (instruments/staff) pass this so the BOM re-renders whenever the
      // SELECTION itself changes — not on every render: search typing re-renders the dropdown
      // many times a second, and recomputing the BOM + conflict check per keystroke would lag on
      // larger datasets. The signature check keeps the first render firing (mount-time init)
      // and any _setSelected/add/remove, while pure dropdown refreshes stay silent.
      const selSig = [...selected].join(',');
      if (onChange && selSig !== lastNotifiedSelection) { lastNotifiedSelection = selSig; onChange(); }
    }
    if (search) {
      search.addEventListener('input', () => { searchTerm = search.value || ''; render(); });
      // Esc inside a non-empty search box clears it first, and stops the keydown from also
      // reaching ui.js's global document-level handler (which would otherwise close the whole
      // modal on the same keypress). An empty box has nothing local to do, so that Esc is left
      // to bubble and closes the modal as usual — one Esc to clear, one more to leave.
      search.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        if (!search.value) return; // let it bubble — closes the modal
        e.stopPropagation();
        search.value = '';
        searchTerm = '';
        render();
      });
    }
    sel.addEventListener('change', () => {
      if (!sel.value) return;
      selected.add(sel.value);
      if (search && search.value) { search.value = ''; searchTerm = ''; } // fresh search after a pick
      render();
      // Ask only the first time an instrument is picked by hand (not when an edit modal seeds
      // existing badges via _setSelected) — and only while it's the sole instrument selected.
      // Opted-out users (checkbox or Settings toggle) skip straight past, same as answering "No".
      if (kind === 'inst' && selected.size === 1 && UI.storage.getItem('skip-single-instrument-prompt') !== '1') {
        confirmSingleInstrumentLock().then((ok) => { if (ok && selected.size === 1) { singleInstrumentLock = true; render(); } });
      }
    });
    // Blocks opening the native dropdown while locked (e.g. no Group/Lab picked yet) —
    // preventDefault on mousedown stops the browser from popping the option list open, and
    // Enter/Space (keyboard) gets the same treatment. Already-picked badges are unaffected.
    sel.addEventListener('mousedown', (e) => {
      if (!locked) return;
      e.preventDefault();
      showLockHint(sel, lockMsg);
    });
    sel.addEventListener('keydown', (e) => {
      if (!locked || (e.key !== 'Enter' && e.key !== ' ')) return;
      e.preventDefault();
      showLockHint(sel, lockMsg);
    });
    wrap._setLocked = (isLocked, msg) => {
      locked = !!isLocked;
      lockMsg = msg || '';
      sel.classList.toggle('locked', locked);
    };
    list.addEventListener('click', (e) => {
      const x = e.target.closest('.token-x');
      if (!x || disabled) return;
      selected.delete(x.parentElement.dataset.id);
      if (kind === 'inst' && selected.size === 0) singleInstrumentLock = false;
      render();
    });
    wrap._setDisabled = (v) => { disabled = !!v; render(); };
    wrap._setSelected = (ids) => {
      selected.clear();
      (ids || []).forEach((id) => { if (byId.has(String(id))) selected.add(String(id)); });
      render();
    };
    // Add a brand-new option (e.g. a person just registered from the nested modal) and select it.
    wrap._addItem = (it) => {
      if (!byId.has(String(it.id))) { items.push(it); byId.set(String(it.id), it); }
      selected.add(String(it.id));
      render();
    };
    // Narrow the dropdown to items matching `fn` (e.g. a Group/Lab filter). Pass null/undefined
    // to clear it. Never touches already-selected badges — only the "not yet picked" dropdown.
    wrap._setFilter = (fn) => { filterFn = fn || null; render(); };
    render();
  }
  /* Tag picker: free-text chips backed by DB.bookingTagCounts() suggestions, modeled on
     mountTokenPicker above but simpler — string values (not numeric ids), no lock/filter/
     onChange, and typing a tag that doesn't already exist creates it. State lives in the DOM
     (chips in .token-list) with the hidden input as the single source of truth for save. */
  function mountTagPicker(m, id) {
    const hidden = m.querySelector('#' + id);
    if (!hidden) return;
    const wrap = hidden.closest('.tag-picker');
    const list = wrap.querySelector('.token-list');
    const search = wrap.querySelector('.tag-search');
    const dropdown = wrap.querySelector('.tag-dropdown');
    const known = DB.bookingTagCounts().slice(); // [{tag, count}], mutated in place as new tags are created
    const selected = UI.parseTags(hidden.value); // existing chips render at mount (edit dialogs)

    function sync() { hidden.value = UI.joinTags(selected); }

    // Known tags not yet selected, narrowed by the lowercased search term (one filtering site,
    // shared by the dropdown and by Enter/blur resolution — mirrors mountTokenPicker's single render).
    function unselectedMatching(term) {
      const selectedLower = new Set(selected.map((t) => t.toLowerCase()));
      const opts = known.filter((k) => !selectedLower.has(k.tag.toLowerCase()));
      return term ? opts.filter((k) => k.tag.toLowerCase().includes(term)) : opts;
    }

    function render() {
      list.innerHTML = selected.map((t) =>
        `<span class="token" data-tag="${esc(t)}"><button type="button" class="token-x" aria-label="Remove ${esc(t)}">&times;</button>${esc(t)}</span>`
      ).join('');
      const term = (search.value || '').trim().toLowerCase();
      const options = unselectedMatching(term);
      let html = options.map((k) =>
        `<button type="button" class="tag-option" data-tag="${esc(k.tag)}">${esc(k.tag)} <span class="tag-count">×${k.count}</span></button>`
      ).join('');
      const typed = search.value.trim();
      if (typed) {
        const existsKnown = known.some((k) => k.tag.toLowerCase() === term);
        const existsSelected = selected.some((t) => t.toLowerCase() === term);
        if (!existsKnown && !existsSelected) {
          html += `<button type="button" class="tag-option tag-create" data-create="${esc(typed)}">Create “${esc(typed)}”</button>`;
        }
      }
      dropdown.innerHTML = html;
      // Stay open while focus is anywhere inside the picker, so Tab can reach the option buttons
      // and Enter/Space on one of them activates it (a search-only check hid the list 150ms after
      // focus moved to the first option, making it unreachable by keyboard).
      const show = wrap.contains(document.activeElement) && dropdown.innerHTML !== '';
      dropdown.hidden = !show;
      sync();
    }

    function select(tag) {
      if (!selected.some((t) => t.toLowerCase() === tag.toLowerCase())) selected.push(tag);
      search.value = '';
      render();
    }
    function create(tag) {
      if (!known.some((k) => k.tag.toLowerCase() === tag.toLowerCase())) known.push({ tag, count: 0 });
      select(tag);
    }

    // Resolve whatever is typed in the search box the way Enter does: an exact (case-insensitive)
    // known tag wins, then a single remaining match, otherwise the text becomes a new tag. Also
    // run when focus leaves the picker, so text typed and then abandoned for the Save button is
    // committed rather than silently dropped (the savers read only the hidden input).
    function resolveTyped() {
      const typed = search.value.trim();
      if (!typed) return;
      const term = typed.toLowerCase();
      const exactKnown = known.find((k) => k.tag.toLowerCase() === term);
      if (exactKnown) { select(exactKnown.tag); return; }
      const visible = unselectedMatching(term);
      if (visible.length === 1) { select(visible[0].tag); return; }
      create(typed);
    }

    search.addEventListener('input', render);
    search.addEventListener('focus', render);
    // focusout bubbles from the search box AND the option buttons; only act once focus has
    // genuinely left the whole picker (checked after the browser has moved it).
    wrap.addEventListener('focusout', () => {
      setTimeout(() => {
        if (wrap.contains(document.activeElement)) return;
        resolveTyped();
        dropdown.hidden = true;
      }, 150);
    });
    dropdown.addEventListener('mousedown', (e) => e.preventDefault());
    dropdown.addEventListener('click', (e) => {
      const opt = e.target.closest('.tag-option');
      if (!opt) return;
      if (opt.dataset.create != null) create(opt.dataset.create);
      else if (opt.dataset.tag != null) select(opt.dataset.tag);
      search.focus(); // keep the keyboard flow inside the box after a pick
    });
    list.addEventListener('click', (e) => {
      const x = e.target.closest('.token-x');
      if (!x) return;
      const tag = x.parentElement.dataset.tag;
      const idx = selected.findIndex((t) => t === tag);
      if (idx >= 0) selected.splice(idx, 1);
      render();
    });
    search.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (!search.value) return; // let it bubble — closes the modal
        e.stopPropagation();
        search.value = '';
        render();
        return;
      }
      if (e.key !== 'Enter') return;
      e.preventDefault();
      e.stopPropagation();
      resolveTyped();
    });
    render();
  }
  function readTokenIds(m, kind) {
    return [...m.querySelectorAll(`.token-picker[data-kind="${kind}"] .token-list .token`)].map((t) => Number(t.dataset.id));
  }

  /* Register a new person from inside the booking modal — reuses the standard addPerson()
     modal (which itself has a "+ Add New" lab picker) and drops the result straight into the
     People picker as a selected badge, so several new people can be added in a row. */
  function bookingAddPerson() {
    const bookingModal = UI.topModal();
    addPerson((newPersonId) => {
      if (newPersonId == null) return;
      const p = DB.row('SELECT id, name, type, organization, department FROM people WHERE id=?', [newPersonId]);
      if (!p) return;
      const picker = bookingModal && bookingModal.querySelector('.token-picker[data-kind="owner"]');
      if (picker && picker._addItem) {
        picker._addItem({
          id: p.id, name: p.name, tip: p.type || 'Person',
          meta: [p.organization, p.department].filter(Boolean).join(' · ') || p.type || ''
        });
      } else {
        refresh();
      }
    });
  }

  /* Minimal rich-text editor for meeting notes. Uses execCommand (deprecated but universally
     supported, fine for a local offline app); output is whitelisted by UI.sanitizeHtml on save —
     inside bookings.create / bookings.update, which receive the editor's raw innerHTML (B14).
     The toolbar only offers bullets + normal text — bold/italic/underline and the font-size
     picker were removed per the owner's request. This is a toolbar-only change: existing notes
     saved with that legacy formatting still render and export exactly as before (sanitize's
     allowed tags and the exports' rich-text walkers are untouched), and paste already strips
     incoming HTML down to plain text below, so nothing new can smuggle that formatting back in. */
  function mountRichText(m, id) {
    const editor = m.querySelector('#' + id);
    if (!editor) return;
    const bar = editor.closest('.rte').querySelector('.rte-toolbar');
    bar.querySelectorAll('.rte-btn').forEach((b) => {
      b.addEventListener('mousedown', (e) => e.preventDefault());     // keep the selection
      b.addEventListener('click', () => { editor.focus(); document.execCommand(b.dataset.cmd, false, null); });
    });
    editor.addEventListener('paste', (e) => {
      e.preventDefault();
      const t = (e.clipboardData || window.clipboardData).getData('text/plain');
      document.execCommand('insertText', false, t);
    });
    // The bold/italic/underline toolbar buttons are gone, but contenteditable still answers to
    // the browser's native Ctrl/Cmd+B/I/U shortcuts on its own — block those explicitly so the
    // removed formatting can't come back through the keyboard.
    editor.addEventListener('keydown', (e) => {
      const mod = e.ctrlKey || e.metaKey;
      if (mod && ['b', 'i', 'u'].includes(e.key.toLowerCase())) e.preventDefault();
    });
  }
  /* ---------------- Booking cost breakdown (live BOM in the modal) ----------------
     Row structure (which instruments/staff have a row at all) is only rebuilt when the
     picker SELECTION changes — via the `onChange` hook on mountTokenPicker — so typing into
     an amount/time input never gets wiped mid-keystroke. Every other change (booking time,
     lab, category, discount, or one of those inputs) re-prices in place via recomputeBomTotals.
     `m._bom` is the small piece of dialog state that survives both: per-id instrument amounts,
     per-id staff partial windows, the lab, a pressed Revoke/Apply, and whether the booking is
     cancelled (locked for money, B11).

     Every NUMBER the breakdown shows comes from bookings.price (js/commands-bookings.js) — the
     same function a save stores from — so the total on screen is the total that is saved. Nothing
     here resolves a rate, a tier, a discount or a policy. `discountPct` is the stored manual
     discount, shown in the admin input so an edit no longer reads 0 while a stored % applies
     (audit LB-01). */
  function bomSectionHtml(prefix, adminOn, discountPct) {
    return `
    <div class="card mt-8" id="${prefix}-bom" style="background:var(--surface-2)">
      <div class="card-title" style="font-size:13px">${ic('tag')} Cost & Time Breakdown</div>
      <div class="faint small mb-8">Instruments</div>
      <div id="${prefix}-bom-instruments"></div>
      <div class="faint small mt-8 mb-8">Facility Staff</div>
      <div id="${prefix}-bom-staff"></div>
      ${adminOn ? `
      <div class="field mt-8" style="max-width:240px">
        <label>Manual Discount % <span class="faint">(admin override, instrument time only)</span></label>
        <input type="number" min="0" max="100" step="1" class="input" id="${prefix}-discount" value="${esc(String(discountPct || 0))}" />
      </div>` : ''}
      <div class="mt-8" id="${prefix}-bom-summary"></div>
      <div id="${prefix}-bom-problems"></div>
    </div>`;
  }

  // Narrows the Assign People dropdown to one lab — an institute-scale relief valve so the
  // researcher picker doesn't list every person in the building. Already-selected badges are
  // unaffected (mountTokenPicker's _setFilter only ever narrows the *dropdown*, never hides a
  // badge), so switching labs mid-booking never drops a cross-lab collaborator you'd picked.
  //
  // With no group picked yet the researcher dropdown is locked (not-allowed cursor + "Choose
  // Group/Lab First" hint) — every booking either gets a lab typed in directly or auto-filled from
  // its project's PI (applyProjectDrivenGroup). `ids.allLabs`, when given, is the "Show all labs"
  // checkbox that escapes the Assign People filter/lock for THIS booking only; the Group select
  // itself is untouched either way — it still decides the discount.
  //
  // The Assign Facility Staff picker is deliberately NOT filtered or locked by the group. The
  // group on a booking says which lab is being billed, and facility staff serve every lab from
  // their own organization ("Bioimaging Core Facility" in the demo data), so filtering them by
  // `it.org === org` hid every staff member on every booking. That is precisely the complaint in
  // issue #14 — a user had to invent a fake "STAFF" group and swap the booking's group back and
  // forth to assign a user and then a staff member. Book under the group the *user* belongs to
  // and add facility staff independently; membership of that picker is decided only by the
  // Facility Staff flag on the person's own record (see bkStaffItems).
  function filterOwnerPickerByGroup(m, org, ids) {
    const allLabsEl = ids && ids.allLabs ? m.querySelector('#' + ids.allLabs) : null;
    const allLabs = !!(allLabsEl && allLabsEl.checked);
    const wrap = m.querySelector('.token-picker[data-kind="owner"]');
    if (!wrap) return;
    if (wrap._setFilter) wrap._setFilter((org && !allLabs) ? (it) => it.org === org : null);
    if (wrap._setLocked) wrap._setLocked(!org && !allLabs, 'Choose Group/Lab First — or tick Show all labs');
  }

  // The "offer" path: a lab is chosen (by hand, or auto-filled from a project's PI). Any Revoke /
  // Apply pressed for the previous lab no longer applies, so it is forgotten; which discount the
  // lab brings (its standing one on a new booking or a changed lab, the saved one when an edit
  // goes back to the lab it was saved with) is bookings.price's decision, not this dialog's.
  function offerGroupDiscount(m, ids, org) {
    selectLab(m, m.querySelector('#' + ids.group), org);
    filterOwnerPickerByGroup(m, org, ids);
    m._bom.groupOrg = org || '';
    delete m._bom.groupDiscount;
    renderBomRows(m, ids);
    recomputeBomTotals(m, ids);
  }

  // The "restore" path: an edit dialog opens on the lab the booking was saved with. Nothing is
  // re-offered — bookings.price, given the booking's id, keeps the discount it was saved with
  // (including one an admin revoked) until the lab or the discount itself is changed.
  function restoreGroupState(m, ids, org) {
    selectLab(m, m.querySelector('#' + ids.group), org);
    filterOwnerPickerByGroup(m, org, ids);
    m._bom.groupOrg = org || '';
    renderBomRows(m, ids);
    recomputeBomTotals(m, ids);
  }

  // Project → Group auto-fill: picking a project fills the Group select from that project's
  // PI's lab (blank if the project has no PI, or no project is selected) and offers that lab's
  // discount. Runs on the Project select's own change, and once at mount for a pre-selected one.
  // A cancelled booking's lab is locked (B11), so there the project changes on its own.
  function applyProjectDrivenGroup(m, ids) {
    if (m._bom.locked) return;
    const projectEl = m.querySelector('#' + ids.project);
    const pid = projectEl && projectEl.value ? Number(projectEl.value) : null;
    const r = pid ? DB.row('SELECT o.organization as org FROM projects p LEFT JOIN people o ON o.id = p.pi_id WHERE p.id=?', [pid]) : null;
    offerGroupDiscount(m, ids, (r && r.org) || '');
  }

  // Revoking a lab's discount on one booking is ambiguous about scope, so ask: just this
  // booking (session-only — the lab's standing rate in Settings is untouched), or every future
  // booking too (writes DB.setGroupDiscount(org, 0), same as editing it in Settings directly).
  // Mirrors UI.confirmModal's promise-that-resolves-null-on-dismiss shape, with a 3rd choice.
  function chooseDiscountScope(org) {
    return new Promise((resolve) => {
      const m = UI.openModal(`
        <div class="head"><span class="t" style="font-weight:600">Remove ${esc(org)}’s Discount</span></div>
        <div class="body"><p class="mt-0 mb-8">Remove it just for this booking, or for every future booking under <strong>${esc(org)}</strong> too? Applying it to future bookings changes that lab’s standing discount in Settings.</p></div>
        <div class="foot">
          <button class="btn btn-secondary" data-act="cancel">Cancel</button>
          <button class="btn btn-secondary" data-act="once">Just This Booking</button>
          <button class="btn btn-danger" data-act="future">Apply to Future Too</button>
        </div>`, null, () => resolve(null));
      const dim = m.closest('.modal-dim');
      m.querySelector('[data-act="cancel"]').onclick = () => { UI.closeDim(dim); resolve(null); };
      m.querySelector('[data-act="once"]').onclick = () => { UI.closeDim(dim); resolve('once'); };
      m.querySelector('[data-act="future"]').onclick = () => { UI.closeDim(dim); resolve('future'); };
    });
  }

  // Either way the booking is saved with groupDiscount 'revoke' (bookings.create/update, Admin
  // Mode). "Apply to Future Too" additionally zeroes the lab's standing discount right here —
  // changing a lab's standing discount is a Settings action, not part of saving a booking.
  async function handleGroupRevoke(m, ids) {
    const org = m._bom.groupOrg;
    const scope = await chooseDiscountScope(org);
    if (!scope) return;
    // Refused without Admin Mode: nothing about the dialog changes (the booking is not marked as
    // having its discount revoked), so the person is not left looking at a total that no longer holds.
    if (scope === 'future' && !requireAdmin('change a lab\u2019s standing discount')) return;
    m._bom.groupDiscount = 'revoke';
    if (scope === 'future') {
      DB.setGroupDiscount(org, 0);
      UI.toast(`${org}’s standing discount removed going forward`);
    } else {
      UI.toast('Discount removed for this booking');
    }
    recomputeBomTotals(m, ids);
  }

  function handleGroupReapply(m, ids) {
    m._bom.groupDiscount = 'apply';
    recomputeBomTotals(m, ids);
  }

  // The rows of the breakdown: one per selected instrument (an amount input for a per-unit one)
  // and one per staff member (their billing window). Only the STRUCTURE is built here — every
  // rate, hour count and line cost cell is filled by recomputeBomTotals from bookings.price. On a
  // cancelled booking the inputs are disabled (B11).
  function renderBomRows(m, ids) {
    const instIds = readTokenIds(m, 'inst');
    const staffIds = readTokenIds(m, 'staff');
    const instItems = instIds.length ? DB.rows(`SELECT id, name, cost_unit FROM instruments WHERE id IN (${instIds.map(() => '?').join(',')})`, instIds) : [];
    const staffItems = staffIds.length ? DB.rows(`SELECT id, name FROM people WHERE id IN (${staffIds.map(() => '?').join(',')})`, staffIds) : [];
    const dis = m._bom.locked ? ' disabled' : '';

    // Drop stashed values for ids that are no longer selected (their row is gone); keep the
    // rest so amounts/partial-times typed for still-selected items survive this rebuild. Not
    // while the dialog is still being mounted: each picker's first render fires this with
    // nothing selected yet, which used to throw away every stored amount and staff window before
    // the edit dialog's badges were even seeded — so an unchanged save re-priced the booking with
    // amounts of 0 and whole-booking staff time (a demo booking went from $856.98 to $409.86).
    if (!m._bom.mounting) {
      Object.keys(m._bom.instrAmounts).forEach((k) => { if (!instIds.includes(Number(k))) delete m._bom.instrAmounts[k]; });
      Object.keys(m._bom.staffWindows).forEach((k) => { if (!staffIds.includes(Number(k))) delete m._bom.staffWindows[k]; });
    }

    const instHost = m.querySelector('#' + ids.prefix + '-bom-instruments');
    if (instHost) {
      instHost.innerHTML = !instItems.length ? '<div class="faint small">No instruments assigned yet.</div>' : instItems.map((it) => {
        const isTime = (it.cost_unit || 'time') === 'time';
        const amt = m._bom.instrAmounts[it.id] != null ? m._bom.instrAmounts[it.id] : 0;
        return `<div class="row mb-8" style="gap:8px;align-items:center">
          <span class="grow small">${esc(it.name)} <span class="faint">(${esc(it.cost_unit || 'time')})</span></span>
          <span class="mono small faint bom-rate" data-id="${it.id}" style="width:70px">—</span>
          ${isTime
            ? `<span class="mono small bom-hours" data-id="${it.id}" style="width:80px">—</span>`
            : `<input type="number" min="0" step="any" class="input bom-amount" data-id="${it.id}" value="${esc(String(amt))}" placeholder="amount" style="width:90px"${dis} />`}
          <span class="mono font-medium bom-line" data-id="${it.id}" style="width:90px;text-align:right">—</span>
        </div>`;
      }).join('');
    }

    const staffHost = m.querySelector('#' + ids.prefix + '-bom-staff');
    if (staffHost) {
      staffHost.innerHTML = !staffItems.length ? '<div class="faint small">No Facility Staff assigned yet.</div>' : staffItems.map((p) => {
        const win = m._bom.staffWindows[p.id] || {};
        // A stored window time the box cannot show says so, until the person types in that box.
        const hint = (which) => storedTimeHint(which === 'start' ? win.storedStart : win.storedEnd, which === 'start' ? 'Start time.' : 'End time.', ` data-staff-id="${esc(String(p.id))}" data-which="${which}"`);
        return `<div class="mb-8"><div class="row" style="gap:8px;align-items:center">
          <span class="grow small">${esc(p.name)}</span>
          <span class="mono small faint bom-rate" data-id="${p.id}" style="width:70px">—</span>
          <input type="time" class="input bom-staff-start" data-id="${p.id}" value="${esc(win.start || '')}"${win.storedStart !== undefined ? dateStored(win.storedStart) : ''} placeholder="full booking" style="width:105px" data-tooltip="Leave blank to bill this person for the entire booking window"${dis} />
          <input type="time" class="input bom-staff-end" data-id="${p.id}" value="${esc(win.end || '')}"${win.storedEnd !== undefined ? dateStored(win.storedEnd) : ''} placeholder="full booking" style="width:105px"${dis} />
          <span class="mono small faint bom-billhours" data-id="${p.id}" style="width:150px">—</span>
          <span class="mono font-medium bom-line" data-id="${p.id}" style="width:90px;text-align:right">—</span>
        </div>${hint('start')}${hint('end')}</div>`;
      }).join('');
      repaintTimeHints(m, ids);
    }
  }

  /* The live total. Reads the dialog exactly as a save would (readBookingForm), asks
     bookings.price, and paints what comes back. On an edit the booking's id goes with it, so:
       - nothing that affects the price changed → `frozen`: the booking keeps the total it was
         saved with, even if a rate has changed since — and that saved total is what is shown;
       - a cancelled booking → `locked`: its saved figures, which cannot change until it is
         reinstated (B11).
     A refusal (a negative amount, a discount over 100, …) is shown in place of the totals: it is
     exactly what a save would refuse. */
  function recomputeBomTotals(m, ids) {
    const input = readBookingForm(m, ids.prefix);
    delete input.note; delete input.repeatUntil; delete input.repeatWeeks; // not priced
    if (ids.excludeId) input.id = Number(ids.excludeId);
    const res = Commands.run('bookings.price', input, { actor: 'ui', admin: UI.storage.getItem('admin-mode') === '1' });
    m._bom.quote = res;
    paintBom(m, ids, res);
  }

  function paintBom(m, ids, res) {
    const p = ids.prefix;
    const cell = (host, cls, id) => m.querySelector(`#${p}-bom-${host} .${cls}[data-id="${id}"]`);
    const set = (el, text) => { if (el) el.textContent = text; };
    const summaryEl = m.querySelector('#' + p + '-bom-summary');
    m.querySelectorAll(`#${p}-bom .bom-rate, #${p}-bom .bom-hours, #${p}-bom .bom-billhours, #${p}-bom .bom-line`).forEach((el) => { el.textContent = '—'; });
    // What a save would refuse about the times and staff hours (bookings.price's `problems`), as
    // a short list under the breakdown — it prices a half-filled form anyway, so the total above
    // is still shown. The negative-amount refusal below replaces the totals instead, as before.
    const problemsEl = m.querySelector('#' + p + '-bom-problems');
    if (problemsEl) {
      const list = res.ok && res.data.problems ? res.data.problems : [];
      problemsEl.innerHTML = list.length
        ? `<div class="action-items mt-8">${list.map((pr) => `<div class="mb-8"><span class="badge warning font-medium">${ic('alert')} ${esc(pr.message)}</span></div>`).join('')}</div>`
        : '';
      // The boxes the problems are about are marked, as a refused save marks them. A booking with instruments or staff and no times is
      // about both boxes, so both are marked.
      const named = new Set(list.map((pr) => pr.field));
      const box = (which) => m.querySelector('#' + (ids[which] || p + '-' + which));
      const noTimes = named.has('start') && !!box('start') && box('start').value === '' && !!box('end') && box('end').value === '';
      ['start', 'end'].forEach((which) => {
        const b = box(which); if (!b) return;
        const on = named.has(which) || noTimes;
        b.classList.toggle('is-invalid', on);
        if (on) b.dataset.liveMark = '1'; else delete b.dataset.liveMark;
      });
    }
    if (!res.ok) {
      const why = res.errors && res.errors[0] ? res.errors[0].message : '';
      if (summaryEl) summaryEl.innerHTML = `<div class="action-items"><span class="badge warning font-medium">${ic('alert')} ${esc(why)}</span></div>`;
      return;
    }
    const d = res.data;
    const row = (label, value, o) => `<div class="row" style="justify-content:space-between${o && o.strong ? ';border-top:1px solid var(--border);padding-top:4px;margin-top:4px' : ''}"><span class="${o && o.strong ? 'font-medium' : 'faint'} small">${label}</span><span class="mono${o && o.strong ? ' font-medium' : ''}"${o && o.id ? ` id="${o.id}"` : ''} ${o && o.big ? 'style="font-size:15px"' : ''}>${value}</span></div>`;
    const totalRow = (total) => row('Total', fmtMoney(total), { strong: true, big: true, id: p + '-bom-total' });

    // A cancelled booking: its saved lines and totals, nothing re-priced (B11).
    if (d.locked) {
      d.instrumentLines.forEach((l) => set(cell('instruments', 'bom-line', l.id), fmtMoney(l.line)));
      d.staffLines.forEach((l) => set(cell('staff', 'bom-line', l.id), fmtMoney(l.line)));
      if (summaryEl) {
        summaryEl.innerHTML = row('Subtotal', fmtMoney(d.subtotal)) + row('Before tax', fmtMoney(d.beforeTax), { strong: true }) +
          totalRow(d.total) + `<div class="faint small mt-8">${ic('archive')} ${esc(res.message)}.</div>`;
      }
      return;
    }

    // An edit that keeps its saved total while today's rates would give a different one: show
    // the saved figures (what a save keeps), not today's lines, which would not add up to them.
    const keepsOther = d.frozen && (d.saved.total !== d.total || d.saved.subtotal !== d.subtotal || d.saved.totalBeforeTax !== d.beforeTax);
    // A kept price shows each line's SAVED amount (bookings.price's saved.instrumentLines /
    // staffLines). The rate cell is left as a dash when rates have moved: today's rate did not
    // produce the saved amount, so it is not shown beside it.
    const savedLine = (kind, id) => (d.frozen ? ((d.saved[kind] || []).find((x) => x.id === id) || null) : null);

    d.instrumentLines.forEach((l) => {
      if (l.isTime) set(cell('instruments', 'bom-hours', l.id), l.hours.toFixed(2) + ' hrs');
      const kept = savedLine('instrumentLines', l.id);
      if (!keepsOther) set(cell('instruments', 'bom-rate', l.id), fmtMoney(l.rate) + (l.isTime ? '/hr' : ''));
      set(cell('instruments', 'bom-line', l.id), fmtMoney(kept ? kept.line : l.line));
    });
    d.staffLines.forEach((l) => {
      // The category's staff percent only merits a mention when it actually changes something.
      const pctNote = d.staffPctFactor !== 1 ? ` <span class="faint">(× ${d.categoryStaffPct}%)</span>` : '';
      const bh = cell('staff', 'bom-billhours', l.id);
      if (bh) bh.innerHTML = l.billHours + (l.billHours === 1 ? ' hr' : ' hrs') + (l.floored ? ' (1hr floor)' : '') + pctNote;
      const kept = savedLine('staffLines', l.id);
      if (!keepsOther) set(cell('staff', 'bom-rate', l.id), fmtMoney(l.rate) + '/hr');
      set(cell('staff', 'bom-line', l.id), fmtMoney(kept ? kept.line : l.line));
    });
    if (!summaryEl) return;

    // Revoke / Apply: the lab's own standing rate decides whether there is anything to toggle —
    // nothing to revoke if the lab has no discount at all; nothing to re-apply once "future too"
    // has zeroed the standing rate. Admin Mode only, like every billing decision.
    const adminOn = UI.storage.getItem('admin-mode') === '1';
    let groupControl = '';
    if (adminOn && d.standingGroupPct > 0) {
      groupControl = d.groupPct > 0
        ? `<button type="button" class="btn btn-ghost btn-xs" data-act="bom-group-revoke" data-tooltip="Remove this lab's discount">Revoke</button>`
        : `<button type="button" class="btn btn-ghost btn-xs" data-act="bom-group-apply" data-tooltip="Restore this lab's standing discount">Apply</button>`;
    }
    const groupLabel = 'Group discount' + (d.groupOrg ? ` (${esc(UI.visibleText(d.groupOrg, { edges: true }))}, ${d.groupPct}%)` : ` (${d.groupPct}%)`);
    const groupRow = (amount) => `<div class="row" style="justify-content:space-between;gap:8px">
        <span class="faint small">${groupLabel}</span>
        <span class="row" style="gap:8px;align-items:center">${groupControl}${amount != null ? `<span class="mono">−${fmtMoney(amount)}</span>` : ''}</span>
      </div>`;

    if (keepsOther) {
      summaryEl.innerHTML =
        row('Subtotal', fmtMoney(d.saved.subtotal)) + groupRow(null) +
        row('Before tax', fmtMoney(d.saved.totalBeforeTax), { strong: true }) +
        totalRow(d.saved.total) +
        `<div class="faint small mt-8">${ic('check')} ${esc(res.message)}: nothing that affects the price has changed, so it keeps the total it was saved with. Changing its times, instruments, staff, lab, category or a discount re-prices it at today's rates.</div>`;
      return;
    }

    // Named tier when the lab has one assigned; otherwise the legacy Internal+External sum.
    const overheadLabel = d.tierId ? `Overhead (${esc(d.tierName)} tier, ${d.overheadPct}%)` : `Overhead (${d.overheadPct}%)`;
    // A subtle note only when the category's policy actually changes something.
    const categoryNote = (d.staffPctFactor !== 1 || d.categoryRequiresStaff)
      ? `<div class="faint small mt-8">${ic('tag')} Category Billing: staff time bills at ${d.categoryStaffPct}%${d.categoryRequiresStaff ? ' · requires a facility staff member' : ''}</div>`
      : '';
    summaryEl.innerHTML =
      row('Subtotal', fmtMoney(d.subtotal)) +
      groupRow(d.groupDiscountAmt) +
      (d.manualPct ? row(`Manual discount (${d.manualPct}%)`, '−' + fmtMoney(d.manualDiscountAmt)) : '') +
      row(overheadLabel, '+' + fmtMoney(d.overheadAmt)) +
      row('Before tax', fmtMoney(d.beforeTax), { strong: true }) +
      row(`Tax (${d.taxPct}%)`, '+' + fmtMoney(d.taxAmt)) +
      totalRow(d.total) +
      categoryNote;
  }

  // Live, as-you-type advisory: clashes, instrument limits, an instrument marked Maintenance or
  // Down, and a category that needs facility staff — all from bookings.conflicts, the same
  // checks bookings.create / bookings.update refuse or ask about at save time. Purely
  // informational; it never blocks typing or saving. A blank date on a NEW booking is checked as
  // today, as the dialog has always done; an edit sends its own id so it never clashes with
  // itself, and the command then skips the advance-notice rule when the date and start are
  // unchanged, exactly as a save does.
  function renderBookingConflicts(m, ids) {
    const host = m.querySelector('#' + ids.prefix + '-conflicts');
    if (!host) return;
    // The question is asked the way Save will see the booking: the date and the times are what readBookingForm sends, so a field the
    // dialog cannot show (a stored date "2026/06/10", a stored time "9:7") is LEFT OUT, and the command takes the stored value for it, and a
    // box the person cleared next to such a text is sent blank, as Save sends it. Sending the box's own blank would ask about no date or no
    // time, and the line would say "No conflicts" for a booking that Save refuses.
    const form = readBookingForm(m, ids.prefix);
    const categoryEl = ids.category ? m.querySelector('#' + ids.category) : null;
    const input = {
      instrumentIds: readTokenIds(m, 'inst'),
      staffIds: readTokenIds(m, 'staff'),
      category: categoryEl ? categoryEl.value || '' : ''
    };
    if (form.date !== undefined) input.date = form.date;
    if (!input.date && ids.dateDefault === 'today') input.date = UI.today(); // a blank date on a NEW booking is checked as today
    if (form.start !== undefined) input.start = form.start;
    if (form.end !== undefined) input.end = form.end;
    if (ids.excludeId) input.excludeId = Number(ids.excludeId);
    // A repeat (New Booking only) is checked on every date, as the save does: the same fields the
    // save sends. A weeks value that is not a whole number is left out rather than refused here.
    if (form.repeatUntil) {
      input.repeatUntil = form.repeatUntil;
      if (Number.isInteger(form.repeatWeeks)) input.repeatWeeks = form.repeatWeeks;
    }
    const res = Commands.run('bookings.conflicts', input, { actor: 'ui' });
    if (!res.ok) { host.innerHTML = ''; return; }
    const d = res.data;
    const badge = (text) => `<span class="badge warning font-medium">${ic('alert')} ${esc(text)}</span>`;
    const repeatHtml = d.repeatAdvisory ? `<div class="action-items mt-8">${badge(d.repeatAdvisory)}</div>` : '';
    const advisoryHtml = repeatHtml + (d.staffAdvisory ? `<div class="action-items mt-8">${badge(d.staffAdvisory)}</div>` : '');
    // A neutral note, not a clash: the booking already overlaps another one, and a save that does not move it is allowed.
    const overlapHtml = d.existingOverlap ? `<div class="faint small mt-8" id="${ids.prefix}-existing-overlap">${esc(d.existingOverlap)}</div>` : '';
    const statusAdvisoryHtml = d.instrumentStatus.length
      ? `<div class="action-items mt-8">${d.instrumentStatus.map(badge).join(' ')}</div>`
      : '';
    // No times yet: nothing to clash with — an empty "no conflicts" line would just be noise.
    if (!d.timesGiven) { host.innerHTML = advisoryHtml + statusAdvisoryHtml; return; }
    if (!d.conflicts.length) {
      host.innerHTML = (d.existingOverlap ? overlapHtml : `<div class="faint small mt-8">${ic('check')} No conflicts with existing bookings.</div>`) + advisoryHtml + statusAdvisoryHtml;
      return;
    }
    // A series' answer already begins "Conflicts on N date(s) — …": it is shown as it stands, the
    // very sentence a save would refuse with, so it needs no "Conflict:" label in front of it.
    host.innerHTML = (d.occurrences > 1
      ? `<div class="action-items mt-8">${badge(d.conflicts.join('; '))}</div>`
      : `<div class="action-items mt-8"><span class="badge warning font-medium">${ic('alert')} Conflict${d.conflicts.length > 1 ? 's' : ''}:</span> ${d.conflicts.map(esc).join('; ')}</div>`) + advisoryHtml + statusAdvisoryHtml;
  }

  function wireBomInputs(m, ids) {
    const recalc = () => recomputeBomTotals(m, ids);
    const recalcConflicts = () => renderBookingConflicts(m, ids);
    const startEl = m.querySelector('#' + ids.start);
    const endEl = m.querySelector('#' + ids.end);
    if (startEl) startEl.addEventListener('input', () => { recalc(); recalcConflicts(); });
    if (endEl) endEl.addEventListener('input', () => { recalc(); recalcConflicts(); });
    const dateEl = ids.date ? m.querySelector('#' + ids.date) : null;
    if (dateEl) dateEl.addEventListener('input', recalcConflicts);
    // A repeat is checked on every date, so changing it re-checks (New Booking only).
    ['repeat-until', 'repeat-weeks'].forEach((suffix) => {
      const repEl = m.querySelector(`#${ids.prefix}-${suffix}`);
      if (repEl) repEl.addEventListener('input', recalcConflicts);
    });
    const projectEl = m.querySelector('#' + ids.project);
    if (projectEl) projectEl.addEventListener('change', () => applyProjectDrivenGroup(m, ids));
    const groupEl = m.querySelector('#' + ids.group);
    if (groupEl) groupEl.addEventListener('change', () => offerGroupDiscount(m, ids, groupEl.value));
    const allLabsEl = ids.allLabs ? m.querySelector('#' + ids.allLabs) : null;
    if (allLabsEl) allLabsEl.addEventListener('change', () => filterOwnerPickerByGroup(m, m._bom.groupOrg, ids));
    // Category decides the staff billing percent and whether staff are required.
    const categoryEl = ids.category ? m.querySelector('#' + ids.category) : null;
    if (categoryEl) categoryEl.addEventListener('change', () => { recalc(); recalcConflicts(); });
    // What is typed is what is priced — and what a save sends. An out-of-range value is refused
    // by the command (shown in place of the totals) rather than quietly clamped here.
    const discEl = m.querySelector('#' + ids.prefix + '-discount');
    if (discEl) discEl.addEventListener('input', recalc);

    // Amount/partial-time inputs live inside rows rebuilt by renderBomRows, so this listener is
    // delegated on the whole modal rather than bound per-row (it survives the row rebuilds).
    m.addEventListener('input', (e) => {
      // A booking's own start or end box: typing in it (and clearing it again) is a decision about a stored text it could not show (timeSent).
      if (e.target.id && (e.target.id === ids.start || e.target.id === ids.end)) {
        e.target.dataset.touched = '1';
        repaintTimeHints(m, ids);
      }
      const amtEl = e.target.closest('.bom-amount');
      if (amtEl) { m._bom.instrAmounts[amtEl.dataset.id] = Number(amtEl.value) || 0; recalc(); return; }
      const stEl = e.target.closest('.bom-staff-start');
      if (stEl) { (m._bom.staffWindows[stEl.dataset.id] = m._bom.staffWindows[stEl.dataset.id] || {}).start = stEl.value; m._bom.staffWindows[stEl.dataset.id].startTouched = true; repaintTimeHints(m, ids); recalc(); return; }
      const etEl = e.target.closest('.bom-staff-end');
      if (etEl) { (m._bom.staffWindows[etEl.dataset.id] = m._bom.staffWindows[etEl.dataset.id] || {}).end = etEl.value; m._bom.staffWindows[etEl.dataset.id].endTouched = true; repaintTimeHints(m, ids); recalc(); return; }
    });
  }

  /* B11: a cancelled booking is locked for money until it is reinstated — its times, instruments
     and amounts, staff and windows, both discounts, lab and category cannot change; its title,
     note, action items, tags, date, project, grant and attendees can. The locked controls are
     disabled with a one-line hint, and readBookingForm does not send them. Reinstating from the
     dialog itself unlocks it in place. */
  const BOOKING_LOCKED_HINT = 'This booking is cancelled. Reinstate it to change its times, instruments, staff or billing.';
  function setBookingLocked(m, ids, locked) {
    m._bom.locked = !!locked;
    [ids.start, ids.end, ids.category, ids.group, ids.prefix + '-discount'].forEach((id) => {
      const el = id && m.querySelector('#' + id);
      if (el) el.disabled = !!locked;
    });
    if (ids.category) m.querySelectorAll(`.vocab-add-btn[data-target="${ids.category}"]`).forEach((b) => { b.disabled = !!locked || !isAdminMode(); });
    ['inst', 'staff'].forEach((kind) => {
      const wrap = m.querySelector(`.token-picker[data-kind="${kind}"]`);
      if (wrap && wrap._setDisabled) wrap._setDisabled(!!locked);
    });
    const hint = m.querySelector('#' + ids.prefix + '-locked-hint');
    if (locked && !hint) {
      const bom = m.querySelector('#' + ids.prefix + '-bom');
      if (bom) bom.insertAdjacentHTML('beforebegin', `<div class="hint" id="${ids.prefix}-locked-hint">${esc(BOOKING_LOCKED_HINT)}</div>`);
    } else if (!locked && hint) {
      hint.remove();
    }
    renderBomRows(m, ids);
    recomputeBomTotals(m, ids);
  }

  function mountBookingModal(m, opts) {
    const ids = opts.ids;
    m._bomIds = ids; // read back by the bom-group-revoke/apply dispatcher cases
    m._bom = { instrAmounts: {}, staffWindows: {}, groupOrg: '', locked: !!opts.locked, mounting: true };
    labsFixed(m, m.querySelector('#' + ids.group), opts.groupOrg);
    (opts.instrumentDetails || []).forEach((row) => { m._bom.instrAmounts[row.instrument_id] = row.amount || 0; });
    // A stored window time the box cannot show (it is not a time of day, "9:7") is kept beside the shown, blank one: while the person has not
    // touched that box it is left out of what is sent, so the command keeps what is stored, the same as the booking's own start and end (timeSent).
    (opts.staffDetails || []).forEach((row) => {
      m._bom.staffWindows[row.person_id] = {
        start: timeShown(row.start_time), end: timeShown(row.end_time),
        storedStart: row.start_time == null ? '' : String(row.start_time), storedEnd: row.end_time == null ? '' : String(row.end_time)
      };
    });

    const refreshBom = () => { renderBomRows(m, ids); recomputeBomTotals(m, ids); renderBookingConflicts(m, ids); };

    mountTokenPicker(m, 'owner', bkPeopleItems());
    mountTokenPicker(m, 'inst', bkInstItems(), refreshBom);
    mountTokenPicker(m, 'staff', bkStaffItems(opts.staffIds), refreshBom);
    mountTagPicker(m, ids.prefix + '-tags');
    mountRichText(m, opts.noteId);
    if (opts.owners) m.querySelector('.token-picker[data-kind="owner"]')._setSelected(opts.owners);
    if (opts.insts) m.querySelector('.token-picker[data-kind="inst"]')._setSelected(opts.insts);
    if (opts.staffIds) m.querySelector('.token-picker[data-kind="staff"]')._setSelected(opts.staffIds);
    // Shown sanitised (what is stored already is); a save sends the editor's HTML and the command
    // sanitises it again.
    if (opts.note) m.querySelector('#' + opts.noteId).innerHTML = UI.sanitizeHtml(opts.note);
    // What the editor holds now is what the person was shown. The browser normalises whatever is
    // assigned to innerHTML, so the comparison at save time is against this, not the stored string:
    // an edit sends the note only if the person changed it (see readBookingForm).
    const noteEditor = m.querySelector('#' + opts.noteId);
    m._bom.noteAtOpen = noteEditor ? noteEditor.innerHTML : '';
    m._bom.mounting = false; // every stored badge is in place: pruning is safe from here on

    wireBomInputs(m, ids);
    if (opts.locked) setBookingLocked(m, ids, true);
    refreshBom();
    // Editing an existing booking opens on the lab it was saved with; a new booking offers the
    // lab of whatever project is preselected.
    if (opts.groupOrg != null) restoreGroupState(m, ids, opts.groupOrg);
    else applyProjectDrivenGroup(m, ids);
  }

  /* The open New / Edit Booking dialog, read into the shape bookings.create / bookings.update /
     bookings.price take (`prefix` 'bk' or 'bke'). What the dialog shows is what it sends:
       - ids from selects and pickers are numbers, null for "none";
       - the note is the editor's raw HTML — the command sanitises it (B14) — and an edit sends it
         only if the person changed it since the dialog opened;
       - the group discount PERCENT is never sent (B4): only the lab, plus 'revoke' / 'apply'
         when an admin pressed one since the lab was last chosen;
       - the manual discount only when the admin input now differs from what it showed, so a
         stored discount is never resent (or, outside Admin Mode, refused);
       - on a cancelled booking, nothing locked for money (B11);
       - repeats (new booking only) when "until" is filled; a blank "every N weeks" is left to
         the command's default of 1. */
  function readBookingForm(m, prefix) {
    const el = (id) => m.querySelector(`#${prefix}-${id}`);
    const val = (id) => (el(id) ? el(id).value || '' : '');
    const idOrNull = (id) => (val(id) ? Number(val(id)) : null);
    const input = {
      title: val('title'),
      projectId: idOrNull('project'), grantId: idOrNull('grant'),
      actions: val('act'), tags: UI.parseTags(val('tags')),
      attendeeIds: readTokenIds(m, 'owner')
    };
    // A new booking always sends its note. An edit sends it only when the person changed it in the
    // editor: the editor shows a stored plain-text note as escaped HTML, so sending it back
    // untouched would rewrite it (`a < b` would be stored as `a &lt; b`). An omitted note is left
    // exactly as stored by bookings.update.
    const noteEl = el('note');
    if (noteEl && (prefix === 'bk' || noteEl.innerHTML !== m._bom.noteAtOpen)) input.note = noteEl.innerHTML || '';
    // The date is sent when the box shows one; a stored value the box could not show is left alone.
    // A BLANK stored date that is still blank is sent as '' so the command asks for a date.
    putDate(input, 'date', el('date'));
    if (!m._bom.locked) {
      const times = timesSent(el('start'), el('end'));
      if (times.start !== undefined) input.start = times.start;
      if (times.end !== undefined) input.end = times.end;
      input.groupOrg = labSent(m, el('group'));
      input.category = val('category');
      input.instruments = readTokenIds(m, 'inst').map((id) => ({ id, amount: Number(m._bom.instrAmounts[id]) || 0 }));
      input.staff = readTokenIds(m, 'staff').map((id) => {
        const w = m._bom.staffWindows[id] || {};
        const entry = { id };
        const win = windowSent(w);
        if (win.start !== undefined) entry.start = win.start;
        if (win.end !== undefined) entry.end = win.end;
        return entry;
      });
      if (m._bom.groupDiscount) input.groupDiscount = m._bom.groupDiscount;
      const disc = el('discount');
      if (disc && Number(disc.value) !== Number(disc.defaultValue)) input.manualDiscountPct = Number(disc.value);
    }
    if (prefix === 'bk' && val('repeat-until')) {
      input.repeatUntil = val('repeat-until');
      if (val('repeat-weeks') !== '') input.repeatWeeks = Number(val('repeat-weeks'));
    }
    return input;
  }

  // The command names the field; the dialog knows which control that is. A list entry
  // (instruments[2].amount, staff[0]) is found through the input that was sent.
  function markBookingField(m, prefix, input) {
    const inputs = {
      title: 'title', date: 'date', start: 'start', end: 'end', projectId: 'project', grantId: 'grant',
      groupOrg: 'group', category: 'category', manualDiscountPct: 'discount', repeatUntil: 'repeat-until', repeatWeeks: 'repeat-weeks'
    };
    const mark = (target) => { if (target && target.classList) target.classList.add('is-invalid'); };
    const picker = (kind) => m.querySelector(`.token-picker[data-kind="${kind}"] .token-select`);
    return (error) => {
      const f = error.field || '';
      if (inputs[f]) { mark(m.querySelector(`#${prefix}-${inputs[f]}`)); return; }
      let r = /^instruments\[(\d+)\]/.exec(f);
      if (r) {
        const it = (input.instruments || [])[Number(r[1])];
        mark((it && m.querySelector(`#${prefix}-bom-instruments .bom-amount[data-id="${it.id}"]`)) || picker('inst'));
        return;
      }
      r = /^staff\[(\d+)\](?:\.(start|end))?/.exec(f);
      if (r) {
        const st = (input.staff || [])[Number(r[1])];
        if (!st) { mark(picker('staff')); return; }
        (r[2] ? [r[2]] : ['start', 'end']).forEach((w) => mark(m.querySelector(`#${prefix}-bom-staff .bom-staff-${w}[data-id="${st.id}"]`)));
        return;
      }
      if (f === 'staff') { mark(picker('staff')); return; }
      if (/^attendeeIds/.test(f)) mark(picker('owner'));
    };
  }

  function newBooking(date, projectId = null, start = '', end = '', instrumentId = null) {
    const allProjects = DB.rows('SELECT id, title, is_archived FROM projects ORDER BY title');
    const pid = projectId != null ? Number(projectId) : null;
    // Clicking an empty slot in the resource timeline passes the lane's instrument through here
    // so the new booking starts pre-locked to it (mountBookingModal -> opts.insts -> _setSelected).
    const instId = instrumentId != null && instrumentId !== '' ? Number(instrumentId) : null;
    const adminOn = UI.storage.getItem('admin-mode') === '1';

    UI.openModal(`
      <div class="head"><span class="modal-title">${ic('calendar')} New Booking</span></div>
      <div class="body"><div class="stack">
        <div class="field"><label>Title *</label><input class="input" id="bk-title" placeholder="e.g. Initial Image Analysis Pipeline Sync" /></div>
        <div class="grid cols-3">
          <div class="field"><label>Date</label><input type="date" class="input" id="bk-date" value="${esc(date || UI.today())}" /></div>
          <div class="field"><label>Start Time</label><input type="time" class="input" id="bk-start" value="${esc(start || '')}" /></div>
          <div class="field"><label>End Time</label><input type="time" class="input" id="bk-end" value="${esc(end || '')}" /></div>
        </div>
        <div class="field">
          <label>Repeat (optional)</label>
          <div class="row" style="gap:6px;align-items:center;flex-wrap:wrap">
            <span class="small">every</span>
            <input type="number" class="input" id="bk-repeat-weeks" min="1" step="1" value="1" style="width:70px" />
            <span class="small">week(s) until</span>
            <input type="date" class="input" id="bk-repeat-until" style="width:170px" />
            <span class="small faint">(blank = no repeat)</span>
          </div>
        </div>
        <div class="grid cols-4">
          <div class="field">
            <label>Project (optional)</label>
            <select class="input" id="bk-project">
              <option value="">-- Facility-wide / No Project --</option>
              ${allProjects.map((p) => `<option value="${p.id}" ${pid === p.id ? 'selected' : ''}>${esc(p.title)}${p.is_archived ? ' (Archived)' : ''}</option>`).join('')}
            </select>
          </div>
          ${grantSelectField('bk-grant', null)}
          ${groupSelectField('bk-group', '')}
          ${vocabField({ category: 'BOOKING_CATEGORY', id: 'bk-category', label: 'Category', placeholder: '-- Select Category --' })}
        </div>
        ${tagsField('bk-tags', '')}

        <div class="faint small mb-8">Assign People = the researchers using this session, from the booking's group. Assign Facility Staff = core staff running or supporting it — only people with "Facility Staff" ticked on their own record appear there.</div>
        ${tokenPickerField('owner', 'Assign People', '+ Add person…')}
        <label class="row small mb-8" style="gap:6px;align-items:center;cursor:pointer" data-tooltip="Lists people from every lab, not just the one chosen above. Doesn't change this booking's billing group — Group/Lab still decides the discount.">
          <input type="checkbox" id="bk-all-labs" /> Show all labs
        </label>
        <div class="row mb-8"><button type="button" class="btn btn-mint btn-sm" data-act="bk-add-person"${gateTip('register a new person', 'Register someone not in the list yet')}>${ic('user')} Register New Person</button></div>
        ${tokenPickerField('inst', 'Assign Instruments', '+ Add instrument…')}
        ${tokenPickerField('staff', 'Assign Facility Staff', '+ Add facility staff…')}
        <div id="bk-conflicts"></div>

        ${bomSectionHtml('bk', adminOn)}

        ${rteField('bk-note')}
        <div class="field"><label>Next Steps / Action Items</label><input class="input" id="bk-act" placeholder="e.g. Transfer RAW Nikon ND2 files to facility NAS" /></div>
      </div></div>
      <div class="foot">
        <button class="btn btn-secondary" data-act="close">Cancel</button>
        <button class="btn btn-primary" data-act="booking-save">Save Booking</button>
      </div>`, (m) => mountBookingModal(m, { noteId: 'bk-note', ids: { prefix: 'bk', start: 'bk-start', end: 'bk-end', date: 'bk-date', dateDefault: 'today', project: 'bk-project', group: 'bk-group', category: 'bk-category', allLabs: 'bk-all-labs' }, insts: instId ? [instId] : undefined }));
  }

  /* Save Booking → bookings.create (js/commands-bookings.js). Every rule — title and date, the
     times (B1) and staff windows (B2), amounts (B3), repeats (B9), clashes and instrument limits,
     a category that needs staff, Admin Mode for a discount, and the two questions (an instrument
     marked Maintenance or Down, an archived project) — is the command's; this reads the dialog,
     asks, and reports. runCommand holds the one-save-at-a-time guard, so a double click on Save
     creates one booking. */
  async function bookingSave() {
    const m = UI.topModal();
    const input = readBookingForm(m, 'bk');
    const res = await runCommand('bookings.create', input, { onError: markBookingField(m, 'bk', input) });
    if (!res) return;
    UI.closeDim(m.closest('.modal-dim'));
    UI.toast(res.message);
    refresh();
  }

  // The Edit Booking hint: this booking has started, so two edits need Admin Mode. Whether it has
  // started is bookings.price's answer (`started`, judged exactly as bookings.update judges it) —
  // the dialog keeps no copy of that rule. Shown only with Admin Mode off, once, under the title.
  function showBookingStartedHint(m, id, adminOn) {
    if (adminOn) return;
    const quote = Commands.run('bookings.price', { id: Number(id) }, { actor: 'ui' });
    if (!quote.ok || !quote.data.started) return;
    const field = m.querySelector('#bke-title') && m.querySelector('#bke-title').closest('.field');
    if (field) field.insertAdjacentHTML('afterend', '<div class="hint" id="bke-admin-hint">This booking has started. Lowering its charge, or moving it to a time that has not started yet, needs Admin Mode.</div>');
  }

  function editBooking(id) {
    const mt = DB.row('SELECT * FROM meetings WHERE id=?', [id]);
    if (!mt) return;
    const allProjects = DB.rows('SELECT id, title, is_archived FROM projects ORDER BY title');
    const currentOwners = DB.rows('SELECT person_id FROM meeting_people WHERE meeting_id=?', [id]).map((r) => r.person_id);
    const currentInstDetails = DB.rows('SELECT instrument_id, amount, line_cost FROM meeting_instruments WHERE meeting_id=?', [id]);
    const currentStaffDetails = DB.rows('SELECT person_id, start_time, end_time, line_cost FROM meeting_staff WHERE meeting_id=?', [id]);
    const adminOn = UI.storage.getItem('admin-mode') === '1';

    UI.openModal(`
      <div class="head"><span class="modal-title">${ic('edit')} Edit Booking</span></div>
      <div class="body"><div class="stack">
        <div class="field"><label>Title *</label><input class="input" id="bke-title" value="${esc(mt.title)}" /></div>
        <div class="grid cols-3">
          <div class="field"><label>Date</label><input type="date" class="input" id="bke-date" value="${esc(mt.date || '')}"${dateStored(mt.date)} /></div>
          <div class="field"><label>Start Time</label><input type="time" class="input" id="bke-start" value="${esc(timeShown(mt.start_time))}"${dateStored(mt.start_time)} />${storedTimeHint(mt.start_time)}</div>
          <div class="field"><label>End Time</label><input type="time" class="input" id="bke-end" value="${esc(timeShown(mt.end_time))}"${dateStored(mt.end_time)} />${storedTimeHint(mt.end_time)}</div>
        </div>
        <div class="grid cols-4">
          <div class="field">
            <label>Project (optional)</label>
            <select class="input" id="bke-project">
              <option value="">-- Facility-wide / No Project --</option>
              ${allProjects.map((p) => `<option value="${p.id}" ${mt.project_id === p.id ? 'selected' : ''}>${esc(p.title)}${p.is_archived ? ' (Archived)' : ''}</option>`).join('')}
            </select>
          </div>
          ${grantSelectField('bke-grant', mt.grant_id, { keepMissing: true })}
          ${groupSelectField('bke-group', mt.group_org || '')}
          ${vocabField({ category: 'BOOKING_CATEGORY', id: 'bke-category', label: 'Category', selected: mt.category || '', placeholder: '-- Select Category --' })}
        </div>
        ${tagsField('bke-tags', mt.tags || '')}

        <div class="faint small mb-8">Assign People = the researchers using this session, from the booking's group. Assign Facility Staff = core staff running or supporting it — only people with "Facility Staff" ticked on their own record appear there.</div>
        ${tokenPickerField('owner', 'Assign People', '+ Add person…')}
        <label class="row small mb-8" style="gap:6px;align-items:center;cursor:pointer" data-tooltip="Lists people from every lab, not just the one chosen above. Doesn't change this booking's billing group — Group/Lab still decides the discount.">
          <input type="checkbox" id="bke-all-labs" /> Show all labs
        </label>
        <div class="row mb-8"><button type="button" class="btn btn-mint btn-sm" data-act="bk-add-person"${gateTip('register a new person', 'Register someone not in the list yet')}>${ic('user')} Register New Person</button></div>
        ${tokenPickerField('inst', 'Assign Instruments', '+ Add instrument…')}
        ${tokenPickerField('staff', 'Assign Facility Staff', '+ Add facility staff…')}
        <div id="bke-conflicts"></div>

        ${bomSectionHtml('bke', adminOn, mt.discount_pct || 0)}

        ${rteField('bke-note')}
        <div class="field"><label>Next Steps / Action Items</label><input class="input" id="bke-act" value="${esc(mt.actions || '')}" /></div>
      </div></div>
      <div class="foot">
        ${mt.is_cancelled
          ? `<button class="btn btn-secondary" data-act="booking-reinstate" data-id="${mt.id}" style="margin-right:auto">${ic('rocket')} Reinstate</button>`
          : `<button class="btn btn-secondary" data-act="booking-del" data-id="${mt.id}" style="margin-right:auto">${ic('archive')} Cancel Booking</button>`}
        <button class="btn btn-secondary" data-act="email-attendees" data-id="${mt.id}">${ic('mail')} Email Attendees</button>
        <button class="btn btn-secondary" data-act="close">Close</button>
        <button class="btn btn-primary" data-act="booking-edit-save" data-id="${mt.id}">Save Changes</button>
      </div>`, (m) => {
        mountBookingModal(m, {
          noteId: 'bke-note', owners: currentOwners,
          insts: currentInstDetails.map((r) => r.instrument_id), staffIds: currentStaffDetails.map((r) => r.person_id),
          instrumentDetails: currentInstDetails, staffDetails: currentStaffDetails,
          note: mt.note, groupOrg: mt.group_org || '', locked: !!mt.is_cancelled,
          ids: { prefix: 'bke', start: 'bke-start', end: 'bke-end', date: 'bke-date', project: 'bke-project', group: 'bke-group', category: 'bke-category', allLabs: 'bke-all-labs', excludeId: mt.id }
        });
        showBookingStartedHint(m, mt.id, adminOn);
      });
  }

  /* Save Changes → bookings.update. The dialog sends its whole state (minus what a cancelled
     booking locks, B11); the command decides whether the booking keeps its saved total (nothing
     priced changed, B12) or is re-priced at today's rates, and enforces everything bookingSave's
     note lists. An existing booking that already breaks B1–B3 is refused, with the field named and
     marked, only once its times, instruments or staff are changed: until then it saves like any
     other (see changedParts in js/commands-bookings.js). */
  async function bookingEditSave(id) {
    const m = UI.topModal();
    const input = Object.assign({ id: Number(id) }, readBookingForm(m, 'bke'));
    const res = await runCommand('bookings.update', input, { onError: markBookingField(m, 'bke', input) });
    if (!res) return;
    UI.closeDim(m.closest('.modal-dim'));
    UI.toast(res.message);
    refresh();
  }

  /* Answers bookings.cancel's `choice` — Admin Mode, a booking that has started and carries a
     charge: keep it or waive it. The abort ("Keep Booking") is the safe way out, so it carries the
     danger colour. Resolves to 'keep', 'waive', or null when the person backs out. The wording is
     the command's; this only lays it out. */
  function chooseCancelBilling(choice) {
    const label = (value) => esc((choice.options.find((o) => o.value === value) || {}).label || value);
    return new Promise((resolve) => {
      const m = UI.openModal(`
        <div class="head"><span class="t" style="font-weight:600">${esc(choice.title)}</span></div>
        <div class="body"><p class="mt-0 mb-8">${esc(choice.message)}</p></div>
        <div class="foot">
          <button class="btn btn-danger" data-act="cancel">Keep Booking</button>
          <button class="btn btn-secondary" data-act="waive">${label('waive')}</button>
          <button class="btn btn-secondary" data-act="keep">${label('keep')}</button>
        </div>`, null, () => resolve(null));
      const dim = m.closest('.modal-dim');
      m.querySelector('[data-act="cancel"]').onclick = () => { UI.closeDim(dim); resolve(null); };
      m.querySelector('[data-act="waive"]').onclick = () => { UI.closeDim(dim); resolve('waive'); };
      m.querySelector('[data-act="keep"]').onclick = () => { UI.closeDim(dim); resolve('keep'); };
    });
  }

  /* Cancelling, not deleting. A booking is an accounting record as much as a diary entry: it says
     the facility held instrument time and staff time on a date, and what that was worth. So a
     cancelled booking stays logged with its line items intact — it just stops blocking the
     instrument's slot, and its charge is kept or dropped by the facility's cancellation rules
     (Settings), with Admin Mode choosing for a booking that has already started. A booking with no
     line items, no attendees and no cost is an empty note, and is deleted instead. All of that,
     and the wording of each question, is bookings.cancel's. Resolves to the command's result, or
     null when nothing happened. */
  async function cancelBooking(id) {
    const res = await runCommand('bookings.cancel', { id: Number(id) }, { choose: chooseCancelBilling });
    if (!res) return null;
    UI.toast(res.message);
    refresh();
    return res;
  }

  /* Reinstating puts the booking back in the schedule, so it holds its instrument and staff time
     again — bookings.reinstate refuses it if that time has since been taken. Pressed inside the
     booking's own Edit dialog (`fromEl`), the dialog was showing the cancelled booking's locked
     form: it is unlocked in place, keeping whatever the person typed, and offers Cancel Booking
     again. */
  async function reinstateBooking(id, fromEl) {
    const res = await runCommand('bookings.reinstate', { id: Number(id) });
    if (!res) return;
    UI.toast(res.message);
    refresh();
    const m = fromEl && fromEl.closest ? fromEl.closest('.modal') : null;
    if (m && m._bom && m._bomIds && document.body.contains(m)) {
      setBookingLocked(m, m._bomIds, false);
      fromEl.outerHTML = `<button class="btn btn-secondary" data-act="booking-del" data-id="${Number(id)}" style="margin-right:auto">${ic('archive')} Cancel Booking</button>`;
    }
  }

  // mailto: URLs hand off to the OS's mail client, and the browser gets no way back into that
  // program afterward — it can't wait for it to open and inject fields into it. Putting the
  // recipients/subject/body IN the mailto URL also has two problems: those URLs are capped by
  // the OS/browser protocol handler (commonly ~2000-2048 chars) so long notes get silently cut
  // off, and it puts attendee emails + meeting notes into a URL that briefly touches browser
  // history / OS process args. So instead: show the composed message in a modal with a copy
  // button per field, and open a completely bare `mailto:` (no params, nothing to truncate or
  // expose) so the user pastes the fields into the blank compose window themselves.
  function emailAttendees(id) {
    const mt = DB.row('SELECT * FROM meetings WHERE id=?', [id]);
    if (!mt) return;

    const people = DB.rows(
      'SELECT p.name, p.email FROM meeting_people mp JOIN people p ON p.id = mp.person_id WHERE mp.meeting_id=?',
      [id]
    );
    // An address is handed to the mail program as it is, so hidden characters are taken out of it first (a record saved before
    // 1.16.1 may hold a direction mark inside one); what is stored is not changed. One that is nothing but hidden characters is no address.
    people.forEach((p) => { p.email = UI.withoutHidden(p.email); });
    const withEmail = people.filter((p) => p.email);
    const withoutEmail = people.filter((p) => !p.email);

    if (!withEmail.length) {
      UI.toast(people.length ? 'No attendee has an email address' : 'This booking has no attendees', 'error');
      return;
    }

    // Notes are a rich-text HTML subset — flatten to plain text for the email body.
    // (Parsed in an inert document: assigning the stored note to a live element's innerHTML would load an <img> in it and run its onerror.)
    const noteText = mt.note ? (function (html) {
      const doc = new DOMParser().parseFromString(String(html), 'text/html');
      return ((doc.body && doc.body.textContent) || '').trim();
    })(mt.note) : '';

    const bodyLines = [];
    if (mt.date) bodyLines.push('Date: ' + UI.fmtDate(mt.date));
    if (noteText) bodyLines.push('', 'Notes:', noteText);
    if (mt.actions) bodyLines.push('', 'Next Steps / Action Items:', mt.actions);

    const attendeesText = withEmail.map((p) => p.email).join(', ');
    const subjectText = (mt.date ? '[' + UI.fmtDate(mt.date) + '] ' : '') + mt.title;
    const bodyText = bodyLines.join('\n');

    UI.openModal(`
      <div class="head"><span class="modal-title">${ic('mail')} Email Attendees</span></div>
      <div class="body"><div class="stack">
        <div class="field">
          <label>Attendees</label>
          <div class="row" style="align-items:flex-start">
            <button type="button" class="btn btn-ghost btn-sm" data-act="copy" data-copy="${esc(attendeesText)}" data-copy-label="Attendees copied" title="Copy Attendees">${ic('copy')}</button>
            <input class="input grow" readonly value="${esc(attendeesText)}" />
          </div>
        </div>
        <div class="field">
          <label>Subject</label>
          <div class="row" style="align-items:flex-start">
            <button type="button" class="btn btn-ghost btn-sm" data-act="copy" data-copy="${esc(subjectText)}" data-copy-label="Subject copied" title="Copy Subject">${ic('copy')}</button>
            <input class="input grow" readonly value="${esc(subjectText)}" />
          </div>
        </div>
        <div class="field">
          <label>Body</label>
          <div class="row" style="align-items:flex-start">
            <button type="button" class="btn btn-ghost btn-sm" data-act="copy" data-copy="${esc(bodyText)}" data-copy-label="Body copied" title="Copy Body">${ic('copy')}</button>
            <textarea class="input grow" readonly rows="6">${esc(bodyText)}</textarea>
          </div>
        </div>
      </div></div>
      <div class="foot">
        <button class="btn btn-secondary" data-act="close">Close</button>
        <button class="btn btn-primary" data-act="email-open-blank">${ic('mail')} Open Email App</button>
      </div>`);

    UI.toast(
      (withoutEmail.length ? withoutEmail.length + ' attendee(s) skipped — no email on file. ' : '') +
      'Copy each field below, then paste it into the blank email that opens.'
    );
  }

  // A booking with no project (facility-wide) only ever appears on the calendar / in its own
  // edit modal — unlike a project-attached one, it has no list row with its own delete icon —
  // so the edit modal needs its own delete entry point, confirmed and closing itself on delete.
  // It is cancelBooking — bookings.cancel deletes an empty booking and cancels any other — and
  // closes the edit dialog it was pressed in once something happened.
  async function deleteBookingFromModal(id, fromEl) {
    const res = await cancelBooking(id);
    if (!res) return;
    const dim = fromEl && fromEl.closest ? fromEl.closest('.modal-dim') : null;
    UI.closeDim(dim && document.body.contains(dim) ? dim : UI.topDim());
  }

  /* ---------------- Custom Key-Value Fields ---------------- */
  function addKV() {
    UI.openModal(`
      <div class="head"><span class="modal-title">${ic('tag')} Add Custom Metadata Field</span></div>
      <div class="body"><div class="stack">
        <div class="field"><label>Field Name / Key *</label><input class="input" id="kv-k" placeholder="e.g. Grant Number, Ethical Protocol #, Lab Code" /></div>
        <div class="field"><label>Value *</label><input class="input" id="kv-v" placeholder="e.g. NIH-R01-EB028456" /></div>
      </div></div>
      <div class="foot">
        <button class="btn btn-secondary" data-act="close">Cancel</button>
        <button class="btn btn-primary" data-act="kv-save" data-project-id="${ctx.project}">Add Field</button>
      </div>`);
  }

  async function kvSave() {
    const m = UI.topModal();
    // Bound to the project this modal was opened for, not whatever ctx.project reads now.
    const projectId = Number(m.querySelector('[data-act="kv-save"]').dataset.projectId) || ctx.project;
    const res = await runCommand('customFields.create', {
      projectId, key: m.querySelector('#kv-k').value, value: m.querySelector('#kv-v').value
    });
    if (!res) return;
    UI.closeDim(m.closest('.modal-dim'));
    UI.toast(res.message);
    refresh();
  }

  function editKV(id) {
    const item = DB.row('SELECT * FROM kv WHERE id=?', [id]);
    if (!item) return;

    UI.openModal(`
      <div class="head"><span class="modal-title">${ic('edit')} Edit Metadata Field</span></div>
      <div class="body"><div class="stack">
        <div class="field"><label>Field Name / Key *</label><input class="input" id="kve-k" value="${esc(item.key)}" /></div>
        <div class="field"><label>Value *</label><input class="input" id="kve-v" value="${esc(item.value)}" /></div>
      </div></div>
      <div class="foot">
        <button class="btn btn-secondary" data-act="close">Cancel</button>
        <button class="btn btn-primary" data-act="kv-edit-save" data-id="${item.id}">Save Field</button>
      </div>`);
  }

  async function kvEditSave(id) {
    const m = UI.topModal();
    const res = await runCommand('customFields.update', {
      id: Number(id), key: m.querySelector('#kve-k').value, value: m.querySelector('#kve-v').value
    });
    if (!res) return;
    UI.closeDim(m.closest('.modal-dim'));
    UI.toast(res.message);
    refresh();
  }

  async function kvDel(id) {
    const res = await runCommand('customFields.delete', { id: Number(id) });
    if (!res) return;
    UI.toast(res.message);
    refresh();
  }

  /* ---------------- Research Outputs (roadmap 3.3, extended by roadmap #41) ----------------
     Cloned from the Custom Key-Value Fields pattern just above — same add/edit/delete shape,
     just with a Type vocab field (vocabField, category OUTPUT_TYPE) in place of the free-text
     key. Feeds Reports.computeFunnelRows' exit stage.

     outputFieldsHtml renders every field the Add and Edit modals share (id prefix 'out'/'oute'),
     including the ones OUTPUT_TYPE_FIELDS (js/consts.js) may hide for the current type — each
     such field's wrapper carries `data-out-field="<name>"` naming exactly the string that map
     uses, so applyOutputTypeFields can show/hide by simple membership test. Hiding is display
     only: a hidden field keeps whatever value it holds in the form, so flipping Type and
     back never drops what was typed — but readOutputForm sends only the fields the dialog is
     showing, and the outputs commands decide what a field the type does not use becomes. */
  function outputFieldsHtml(prefix, item = {}) {
    const file = item.file_id ? DB.row('SELECT * FROM files WHERE id=?', [item.file_id]) : null;
    const fileName = (file && file.name) || item.file_name || '';
    const fileKind = file ? file.kind : 'upload';
    const fileLine = item.file_id ? `
        <div class="field">
          <label>Attachment</label>
          <div class="row" style="gap:8px;align-items:center">
            <span class="small faint">Attached File: ${esc(fileName)}</span>
            ${fileKind === 'upload' ? `<button type="button" class="btn btn-secondary btn-sm" data-act="download-file" data-id="${esc(item.file_id)}" data-name="${esc(fileName)}">Download</button>` : ''}
          </div>
        </div>` : '';
    // A new output starts on 'publication'. An existing one shows what it holds — including a
    // blank type on an old record, which must stay blank through an edit of something else
    // rather than quietly become 'publication'.
    return `
        ${vocabField({ category: 'OUTPUT_TYPE', id: `${prefix}-type`, selected: item.type || (item.id != null ? '' : 'publication'), label: 'Type', required: true })}
        <div class="field"><label>Title *</label><input class="input" id="${prefix}-title" value="${esc(item.title || '')}" placeholder="e.g. Volumetric mapping of pancreatic islet distribution..." /></div>
        <div class="field" data-out-field="reference"><label id="${prefix}-reference-label">Reference</label><input class="input" id="${prefix}-reference" value="${esc(item.reference || '')}" placeholder="e.g. journal citation, DOI, grant report title" /></div>
        <div class="field" data-out-field="doi"><label>DOI</label><input class="input" id="${prefix}-doi" value="${esc(item.doi || '')}" placeholder="e.g. 10.1000/xyz123" /></div>
        <div class="field" data-out-field="url"><label>URL</label><input class="input" id="${prefix}-url" value="${esc(item.url || '')}" placeholder="https://..." /></div>
        <div class="field" data-out-field="authors">
          <label>Authors</label>
          <textarea class="input" id="${prefix}-authors" rows="2">${esc(item.authors || '')}</textarea>
          <div class="hint">One author per line, or separate with semicolons.</div>
        </div>
        <div class="field" data-out-field="acknowledges_facility">
          <label class="row" style="gap:6px;align-items:center"><input type="checkbox" id="${prefix}-ack" ${item.acknowledges_facility ? 'checked' : ''} /> Acknowledges the Facility</label>
        </div>
        <div class="field"><label>Date</label><input type="date" class="input" id="${prefix}-date" value="${esc(item.date || '')}"${dateStored(item.date)} /></div>
        <div class="field"><label>Note</label><textarea class="input" id="${prefix}-note" rows="2">${esc(item.note || '')}</textarea></div>
        <input type="hidden" id="${prefix}-file-id" value="${esc(item.file_id || '')}" />
        ${fileLine}`;
  }

  /* Shows/hides each `[data-out-field]` wrapper in `modalEl` per the current Type selection's
     OUTPUT_TYPE_FIELDS entry (falling back to .default for a facility-added type not in the
     map, so a new vocab term shows every field rather than silently hiding one), and relabels
     the Reference field's <label> to that type's referenceLabel. Title/Date/Note have no
     `data-out-field` wrapper and are therefore always visible, per the map's own contract. */
  function applyOutputTypeFields(modalEl, prefix) {
    if (!modalEl) return;
    const typeSel = modalEl.querySelector(`#${prefix}-type`);
    if (!typeSel) return;
    const def = window.OUTPUT_TYPE_FIELDS[typeSel.value] || window.OUTPUT_TYPE_FIELDS.default;
    modalEl.querySelectorAll('[data-out-field]').forEach((wrap) => {
      wrap.hidden = !def.fields.includes(wrap.dataset.outField);
    });
    const refLabel = modalEl.querySelector(`#${prefix}-reference-label`);
    if (refLabel) refLabel.textContent = def.referenceLabel;
  }

  // prefill: { title, fileId, fileName, type } — used when an output is logged straight from an
  // attached file (e.g. a PDF whose /Title was sniffed) so the form opens already carrying that
  // file's link and a sensible starting title/type instead of an empty form.
  function addOutput(projectId, prefill = {}) {
    const item = { type: prefill.type || 'publication', title: prefill.title || '', file_id: prefill.fileId || null, file_name: prefill.fileName || '' };
    UI.openModal(`
      <div class="head"><span class="modal-title">${ic('tag')} Add Research Output</span></div>
      <div class="body"><div class="stack">
        ${outputFieldsHtml('out', item)}
      </div></div>
      <div class="foot">
        <button class="btn btn-secondary" data-act="close">Cancel</button>
        <button class="btn btn-primary" data-act="output-save" data-project-id="${projectId}">Add Output</button>
      </div>`, (m) => {
      applyOutputTypeFields(m, 'out');
      const typeSel = m.querySelector('#out-type');
      if (typeSel) typeSel.addEventListener('change', () => applyOutputTypeFields(m, 'out'));
    });
  }

  // Reads the open Add/Edit Research Output dialog into the shape outputs.create / outputs.update
  // take. `prefix` is 'out' for the add dialog and 'oute' for the edit one. It sends the fields the
  // dialog SHOWS: one the chosen type hides (applyOutputTypeFields) is left out, so the command
  // can tell "the person typed this" from "the form was merely carrying it" and an edit of
  // something else does not erase a value an older record holds. The hidden #…-file-id input
  // carries the linked file (the form has no control to detach it, so it round-trips on edit).
  function readOutputForm(m, prefix) {
    const el = (id) => m.querySelector(`#${prefix}-${id}`);
    const shown = (field) => { const wrap = m.querySelector(`[data-out-field="${field}"]`); return !wrap || !wrap.hidden; };
    const fileIdRaw = el('file-id').value.trim();
    const input = {
      type: el('type').value, title: el('title').value, note: el('note').value,
      fileId: fileIdRaw ? Number(fileIdRaw) : null
    };
    putDate(input, 'date', el('date'));
    if (shown('reference')) input.reference = el('reference').value;
    if (shown('doi')) input.doi = el('doi').value;
    if (shown('url')) input.url = el('url').value;
    if (shown('authors')) input.authors = el('authors').value;
    if (shown('acknowledges_facility')) input.acknowledgesFacility = el('ack').checked;
    return input;
  }

  async function outputSave() {
    const m = UI.topModal();
    const projectId = Number(m.querySelector('[data-act="output-save"]').dataset.projectId) || ctx.project;
    const res = await runCommand('outputs.create', Object.assign({ projectId }, readOutputForm(m, 'out')));
    if (!res) return;
    UI.closeDim(m.closest('.modal-dim'));
    UI.toast(res.message);
    refresh();
  }

  function editOutput(id) {
    const item = DB.row('SELECT * FROM project_outputs WHERE id=?', [id]);
    if (!item) return;

    UI.openModal(`
      <div class="head"><span class="modal-title">${ic('edit')} Edit Research Output</span></div>
      <div class="body"><div class="stack">
        ${outputFieldsHtml('oute', item)}
      </div></div>
      <div class="foot">
        <button class="btn btn-secondary" data-act="close">Cancel</button>
        <button class="btn btn-primary" data-act="output-edit-save" data-id="${item.id}">Save Changes</button>
      </div>`, (m) => {
      applyOutputTypeFields(m, 'oute');
      const typeSel = m.querySelector('#oute-type');
      if (typeSel) typeSel.addEventListener('change', () => applyOutputTypeFields(m, 'oute'));
    });
  }

  async function outputEditSave(id) {
    const m = UI.topModal();
    const res = await runCommand('outputs.update', Object.assign({ id: Number(id) }, readOutputForm(m, 'oute')));
    if (!res) return;
    UI.closeDim(m.closest('.modal-dim'));
    UI.toast(res.message);
    refresh();
  }

  async function outputDel(id) {
    const res = await runCommand('outputs.delete', { id: Number(id) });
    if (!res) return;
    UI.toast(res.message);
    refresh();
  }

  /* Read-only detail view: opened from the Research Outputs list (data-act="output-view"),
     e.g. when a facility manager wants the full record — DOI link, author list, acknowledgement
     flag, attached file — without dropping into the edit form. "Edit" hands off to editOutput. */
  function viewOutput(id) {
    const item = DB.row('SELECT * FROM project_outputs WHERE id=?', [id]);
    if (!item) return;
    const def = window.OUTPUT_TYPE_FIELDS[item.type] || window.OUTPUT_TYPE_FIELDS.default;
    const doiHref = item.doi ? UI.doiUrl(item.doi) : '';
    const authors = UI.splitAuthors(item.authors || '');
    const file = item.file_id ? DB.row('SELECT * FROM files WHERE id=?', [item.file_id]) : null;
    // Blank `date` falls back to the LOCAL calendar day it was logged, via DB.outputEffectiveDate
    // — the same rule the Project Detail ordering and exports use (never the UTC day `created_at`
    // would give if fed straight to UI.fmtDate, which reads it as a plain date string).
    const dateLine = item.date ? UI.fmtDate(item.date) : (UI.fmtDate(DB.outputEffectiveDate(item)) + ' (logged)');

    UI.openModal(`
      <div class="head"><span class="modal-title">${ic('eye')} Research Output</span></div>
      <div class="body"><div class="stack">
        <div class="field"><span class="badge neutral" style="text-transform:capitalize">${esc(item.type)}</span></div>
        <div class="field"><label>Title</label><div>${esc(item.title)}</div></div>
        ${item.reference ? `<div class="field"><label>${esc(def.referenceLabel)}</label><div>${esc(item.reference)}</div></div>` : ''}
        ${item.doi ? `<div class="field"><label>DOI</label><div><a class="file-link" href="${esc(doiHref)}" target="_blank" rel="noopener noreferrer">${esc(item.doi)}</a></div></div>` : ''}
        ${item.url && UI.isSafeUrl(item.url) ? `<div class="field"><label>URL</label><div><a class="file-link" href="${esc(item.url)}" target="_blank" rel="noopener noreferrer">${esc(item.url)}</a></div></div>` : ''}
        <div class="field"><label>Authors</label>${authors.length ? `<ul>${authors.map((a) => `<li>${esc(a)}</li>`).join('')}</ul>` : '<div>—</div>'}</div>
        <div class="field"><label>Date</label><div>${dateLine}</div></div>
        ${item.note ? `<div class="field"><label>Note</label><div>${esc(item.note)}</div></div>` : ''}
        <div class="field"><div>Facility acknowledged: ${item.acknowledges_facility ? 'Yes' : 'No'}</div></div>
        ${file ? `<div class="field"><label>Attached File</label><div class="row" style="gap:8px;align-items:center"><span>${esc(file.name)}</span>${file.kind === 'upload' ? `<button type="button" class="btn btn-secondary btn-sm" data-act="download-file" data-id="${file.id}" data-name="${esc(file.name)}">Download</button>` : ''}${file.kind === 'link' && UI.isSafeUrl(file.path) ? `<a class="file-link" href="${esc(file.path)}" target="_blank" rel="noopener noreferrer">Open ${ic('external')}</a>` : ''}</div></div>` : ''}
      </div></div>
      <div class="foot">
        <button class="btn btn-secondary" data-act="close">Close</button>
        <button class="btn btn-primary" data-act="output-edit" data-id="${item.id}">Edit</button>
      </div>`);
  }

  /* Drop-a-PDF / pick-a-PDF path onto the Research Outputs card: stores the file through the
     exact same files/uploads path fSave uses for a plain attachment (INSERT INTO files, then
     DB.saveUpload keyed on the same `${pid}_${Date.now()}_${name}` storageKey), so a PDF logged
     this way is just an ordinary upload as far as download-file/deleteFile are concerned. The
     only extra step is sniffing a starting title out of the PDF's own metadata (falling back to
     the filename) and handing the file straight to addOutput's prefill so the Add Output form
     opens already carrying the link — if the visitor cancels that dialog, the PDF simply stays
     attached with no output record, per the note on this task. */
  async function importOutputFile(projectId, file) {
    if (!file) return;
    const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name || '');
    if (!isPdf) { UI.toast('Drop a PDF file to log it as a research output.', 'error'); return; }
    // The file's record is written before the file itself is stored: a copy received from another device in between would remove the
    // file it does not know about. Device sync waits until this is done (see syncGateOpen).
    fileImports += 1;
    try {
      const pid = Number(projectId) || ctx.project;
      const name = file.name;
      const bytes = await file.arrayBuffer();
      const fallbackTitle = name.replace(/\.pdf$/i, '');
      const title = UI.pdfTitleFromBytes(bytes) || fallbackTitle;
      const storageKey = `${pid}_${Date.now()}_${name}`;

      DB.run('INSERT INTO files (project_id, name, kind, path) VALUES (?,?,?,?)', [pid, name, 'upload', storageKey]);
      const inserted = DB.row('SELECT last_insert_rowid() as id');
      const fileId = inserted && inserted.id;
      try {
        await DB.saveUpload(storageKey, file);
      } catch (saveErr) {
        // The files row now points at a blob that was never written — remove it (and
        // best-effort clear the storage key, in case saveUpload partially wrote it) rather than
        // leaving a record that can never be downloaded, then report the original failure.
        DB.run('DELETE FROM files WHERE id=?', [fileId]);
        try { await DB.deleteUpload(storageKey); } catch (e) { console.error('deleteUpload failed', e); }
        throw saveErr;
      }

      addOutput(pid, { title, fileId, fileName: name, type: 'publication' });
      UI.toast('File attached — fill in the output details');
      refresh();
    } catch (err) {
      handleActError(err);
    } finally {
      fileImports -= 1;
      pokeSync();
    }
  }

  // Delegated from the drop zone's own "or click to choose a file" control — the drop zone lives
  // on whatever screen is currently rendered (Project Detail's Research Outputs card), so the
  // hidden file input is found by data attribute rather than held onto across renders.
  function pickOutputFile(projectId) {
    const input = document.querySelector('[data-output-file-input]');
    if (input) input.click();
  }

  /* ---------------- Files CRUD ---------------- */
  function addFile() {
    UI.openModal(`
      <div class="head"><span class="modal-title">${ic('file')} Attach File or Link</span></div>
      <div class="body"><div class="stack">
        <div class="field">
          <label>Upload File (Instant IndexedDB Storage)</label>
          <input type="file" class="input" id="f-file" />
        </div>
        <div class="divider"></div>
        <div class="field">
          <label>Or Web Link / File Share Path</label>
          <input class="input" id="f-link" placeholder="https://drive.google.com/... or \\\\server\\share\\data" />
        </div>
      </div></div>
      <div class="foot">
        <button class="btn btn-secondary" data-act="close">Cancel</button>
        <button class="btn btn-primary" data-act="f-save" data-project-id="${ctx.project}">Save Attachment</button>
      </div>`);
  }

  async function fSave() {
    fileImports += 1;
    try { await fSaveNow(); } finally { fileImports -= 1; pokeSync(); }
  }
  async function fSaveNow() {
    const m = UI.topModal();
    const fileInput = m.querySelector('#f-file');
    const link = m.querySelector('#f-link').value.trim();
    // Bound to the project this modal was opened for, not whatever ctx.project reads now.
    const pid = Number(m.querySelector('[data-act="f-save"]').dataset.projectId) || ctx.project;

    if (fileInput.files.length) {
      const f = fileInput.files[0];
      const name = f.name;
      const storageKey = `${pid}_${Date.now()}_${name}`;

      DB.run('INSERT INTO files (project_id, name, kind, path) VALUES (?,?,?,?)', [pid, name, 'upload', storageKey]);
      await DB.saveUpload(storageKey, f);
      UI.closeDim(m.closest('.modal-dim'));
      UI.toast('File attached');
      refresh();
    } else if (link) {
      DB.run('INSERT INTO files (project_id, name, kind, path) VALUES (?,?,?,?)', [pid, link, 'link', link]);
      UI.closeDim(m.closest('.modal-dim'));
      UI.toast('Link added');
      refresh();
    } else {
      UI.toast('Choose a file or enter a link', 'error');
    }
  }

  async function downloadFile(id, name) {
    const f = DB.row('SELECT * FROM files WHERE id=?', [id]);
    if (!f || f.kind !== 'upload') return;

    const blob = await DB.getUpload(f.path);
    if (!blob) {
      UI.toast('File not found in local storage', 'error');
      return;
    }

    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  async function deleteFile(id) {
    const f = DB.row('SELECT name, kind, path FROM files WHERE id=?', [id]);
    if (!f) return;
    const ok = await UI.confirmModal('Delete Attachment', `Delete "${esc(f.name)}"? This cannot be undone.`, { danger: true, confirmText: 'Delete' });
    if (!ok) return;

    DB.run('DELETE FROM files WHERE id=?', [id]);
    // M9: kind='link' rows have no blob (path is just the URL/share path itself, never an
    // uploads: key) — only an actual upload has a blob in IndexedDB to clean up. Awaited AFTER
    // the row delete above (a sync write) so a failed blob cleanup never blocks or rolls back the
    // record itself — but the toast/refresh below now wait on it too, so a failure here is
    // reported honestly instead of assumed away.
    if (f.kind === 'upload' && f.path) {
      try {
        await DB.deleteUpload(f.path);
      } catch (e) {
        console.error('deleteUpload failed', e);
        UI.toast('Attachment record removed, but its file could not be fully cleared from local storage.', 'error');
        refresh();
        return;
      }
    }
    UI.toast('Attachment removed');
    refresh();
  }

  /* ---------------- Backup & Restore ---------------- */
  function doBackup() { return performBackupDownload('manual'); }

  // Row-count line for the restore preview dialog — same five core tables inspectBackupCandidate
  // requires to exist (H1), read either from the uploaded file's preview or the live database.
  // confirmModal wraps its body in one <p>, so this stays inline (<br>, no block elements) rather
  // than nested <div>s, which a browser would otherwise close that <p> early to make room for.
  function restorePreviewLine(label, key, live, incoming) {
    return `${esc(label)}: ${live.counts[key]} → ${incoming.counts[key]}`;
  }

  async function doRestore() {
    if (!requireAdmin('restore a backup')) return;
    // Check the read-only guard before even opening the file picker — DB.restoreBackup() also
    // refuses (see its own assertWritable() call), but there's no reason to make a visitor pick a
    // file and step through the whole preview/confirm flow only to be refused at the very end.
    if (DB.isReadOnly) {
      UI.toast('This tab is read-only because the database is open in another tab.', 'error');
      return;
    }
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'application/json';
    input.onchange = async () => {
      const f = input.files[0];
      if (!f) return;
      // The picker and the confirmation take as long as the person takes, and Admin Mode may have
      // been switched off meanwhile: it is read again here and once more just before the restore.
      if (!requireAdmin('restore a backup')) return;
      const text = await f.text();
      let data;
      try {
        data = JSON.parse(text);
      } catch (e) {
        UI.toast('Restore failed: that file is not valid JSON.', 'error');
        return;
      }

      // H1: validate BEFORE ever touching the live database or showing a confirm dialog that
      // implies this file is usable. inspectBackupCandidate opens the bytes in a scratch
      // database and throws with a user-facing message on anything short of every core table
      // (projects/people/instruments/meetings/milestones) existing and being queryable.
      let preview;
      try {
        preview = await DB.inspectBackupCandidate(data);
      } catch (e) {
        UI.toast('Restore failed: ' + e.message, 'error');
        return;
      }
      // A demo-origin backup (buildBackup's `demo` marker — absent on pre-1.11 files, which are
      // treated as real per the package brief) must never be restored into a real facility's
      // data; the sandbox itself is free to accept either, since nothing there is real.
      if (preview.demo && !window.IS_DEMO) {
        UI.toast('Restore failed: this backup was exported from the demo sandbox and cannot be restored into real facility data.', 'error');
        return;
      }

      const live = DB.liveSummary();
      const previewRows = [
        restorePreviewLine('Projects', 'projects', live, preview),
        restorePreviewLine('People', 'people', live, preview),
        restorePreviewLine('Instruments', 'instruments', live, preview),
        restorePreviewLine('Bookings', 'meetings', live, preview),
        restorePreviewLine('Milestones', 'milestones', live, preview),
      ].join('<br>');
      const meta = [
        preview.created ? `backup created ${esc(String(preview.created).slice(0, 10))}` : '',
        preview.newestBooking ? `newest booking ${esc(preview.newestBooking)}` : '',
      ].filter(Boolean).join(', ');

      // Skip the safety copy when there's effectively nothing to lose — same emptiness check
      // the auto-backup skip uses (hasAnyData), so an empty/fresh DB doesn't produce a pointless
      // download or hold up the confirm dialog with a promise that has nothing to protect.
      const willSafetyBackup = hasAnyData();
      const body = `Restoring will replace your current database with the uploaded file (current → backup):<br><br>${previewRows}${meta ? `<br><br>${esc(meta)}` : ''}<br><br>${willSafetyBackup ? 'A safety copy of your current data will be downloaded first. ' : ''}${syncReachSentence().trim() ? syncReachSentence().trim() + ' ' : ''}Continue?`;
      const ok = await UI.confirmModal('Restore Facility Backup', body, { danger: true, confirmText: 'Restore' });
      if (!ok) return;
      if (!requireAdmin('restore a backup')) return;
      try {
        if (willSafetyBackup) await performBackupDownload('pre-restore');
        await withWholeDb(() => DB.restoreBackup(data));
        UI.toast('Database restored successfully');
        route('projects');
      } catch (e) {
        // DB.restoreBackup's own assertWritable() guard already shows the read-only toast — don't
        // double it with a second "Restore failed: ..." message for the exact same reason.
        if (!e || !e.dbReadOnly) UI.toast('Restore failed: ' + e.message, 'error');
      }
    };
    input.click();
  }

  /* ---------------- Billing Rates & Admin Mode (Settings) ----------------
     Admin mode is a local, unsecured Settings toggle — there is no login in this app, so it
     cannot be real access control. It only decides whether the group-discount editor and the
     per-booking manual discount override are shown; anyone with this browser can flip it on. */
  function toggleAdminMode() {
    const on = UI.storage.getItem('admin-mode') === '1';
    UI.storage.setItem('admin-mode', on ? '0' : '1');
    paintAdminMode();
    refresh();
  }

  // Overhead is no longer set here (roadmap 2.2 replaced the flat Internal/External pair with
  // named Pricing Tiers, below) — this now only writes the two rates every booking still applies
  // the same way regardless of tier: tax and the currency symbol. The legacy overhead_internal/
  // overhead_external app_config keys are left exactly as migrate() found or seeded them; they're
  // still read by DB.resolveOverheadForOrg as the fallback for any lab with no tier assigned.
  function saveBillingRates() {
    if (!requireAdmin('change the billing rates')) return;
    const taxEl = document.getElementById('cfg-tax');
    const curEl = document.getElementById('cfg-currency');
    if (!taxEl) return;
    const taxPct = Number(taxEl.value) || 0;
    if (rejectOutOfPercentRange(taxPct, 'Tax %')) return;
    // Validated-all-or-nothing: both config keys are one logical save, so a mid-write failure
    // (e.g. a storage error between the two setConfig calls) must never leave tax and currency
    // out of sync with each other.
    DB.transaction(() => {
      DB.setConfig('tax_pct', taxPct);
      DB.setConfig('currency', curEl.value.trim() || '$');
    });
    UI.toast('Billing rates saved');
    refresh();
  }

  // Whether a cancelled booking's charge still counts toward Project Costs, split by whether the
  // cancellation happens before or after the booking's scheduled start time. Read by cancelBooking
  // (and mirrored in its confirm-dialog copy) so the rule applied and the rule described can never
  // drift apart. Defaults (before=dropped, after=kept) reproduce the app's original hard-coded
  // behavior exactly, so a database with no config rows behaves identically to before this feature.
  // Only Admin Mode may change them (owner's rulings B13/B17/S4: a charge that stands is waived
  // only by Admin Mode) — otherwise "after start: charge dropped" would waive every charge without
  // it. The card disables its controls when Admin Mode is off; this refuses anyway, because a
  // disabled control can be switched back on from the page.
  function saveCancellationRules() {
    const beforeEl = document.getElementById('cfg-cancel-before-charge');
    const afterEl = document.getElementById('cfg-cancel-after-charge');
    if (!beforeEl || !afterEl) return;
    if (!requireAdmin('change the cancellation rules')) return;
    DB.setConfig('cancel_before_start_charge', Number(beforeEl.value) === 1 ? 1 : 0);
    DB.setConfig('cancel_after_start_charge', Number(afterEl.value) === 1 ? 1 : 0);
    UI.toast('Cancellation rules saved');
    refresh();
  }

  /* ---------------- Assistant Connection (Settings) ----------------
     The bridge (js/bridge.js) connects this tab to the helper an AI assistant talks to. It is off
     until the person turns it on here; it adds no rule and no write of its own (every request ends
     in Commands.runExternal), and every change it is asked for waits for an Allow in the approval
     dialog. This is only the card's half: reading its two fields, switching it on and off. */
  function startAssistantBridge() {
    if (!global.Bridge) return;
    Bridge.onChange(paintAssistantStatus);
    // The settings live in localStorage, which every tab of this site shares: when another tab changes one, this tab's card says so at
    // once, so it never shows a switch in a state it is not in. (A storage event is never fired in the tab that made the change.)
    global.addEventListener('storage', (e) => { if (Bridge.isSettingKey(e.key)) repaintAssistantCard(); });
    Bridge.start({ atBoot: true });
  }

  // The Assistant Connection card drawn again from what is stored, keeping what is being typed in its two boxes.
  function repaintAssistantCard() {
    const card = document.getElementById('assistant-card');
    if (!card || !global.Views || !Views.assistantCard) return;
    const port = document.getElementById('assistant-port');
    const code = document.getElementById('assistant-code');
    const typing = { port: port ? port.value : null, code: code ? code.value : null, type: code ? code.type : 'password', focus: document.activeElement && card.contains(document.activeElement) ? document.activeElement.id : '' };
    const wrap = document.createElement('div');
    wrap.innerHTML = Views.assistantCard();
    const next = wrap.firstElementChild;
    if (!next) return;
    card.replaceWith(next);
    const port2 = document.getElementById('assistant-port');
    const code2 = document.getElementById('assistant-code');
    // What the person had typed and not saved is theirs; a value that was just saved elsewhere is shown only if they had not touched the box.
    if (port2 && typing.port !== null && port && port.defaultValue !== undefined && typing.port !== String(port.defaultValue)) port2.value = typing.port;
    if (code2 && typing.code !== null && code && typing.code !== String(code.defaultValue)) code2.value = typing.code;
    // A code that was being shown stays shown after the card is drawn again (restoring it is no new request to see it) only while Admin Mode is on.
    if (code2 && typing.type === 'text' && isAdminMode()) toggleAssistantCodeVisible(document.getElementById('assistant-code-toggle'), true);
    if (typing.focus) { const f = document.getElementById(typing.focus); if (f && f.focus) f.focus(); }
  }

  // Patches the status line in place (a re-render would wipe a code the person is still typing).
  function paintAssistantStatus() {
    const el = document.getElementById('assistant-status');
    if (!el) return;
    el.dataset.status = Bridge.status();
    const text = el.querySelector('.assistant-status-text');
    if (text) text.textContent = Bridge.describe();
  }

  // The card's two fields as the bridge stores them, or null (with the offending field marked and a
  // toast) when one is not usable.
  function readAssistantFields() {
    const portEl = document.getElementById('assistant-port');
    const codeEl = document.getElementById('assistant-code');
    if (!portEl || !codeEl) return null;
    const portNum = Number(portEl.value);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      portEl.classList.add('is-invalid');
      UI.toast('Enter a port from 1 to 65535.', 'error');
      return null;
    }
    const code = codeEl.value.trim();
    if (!code) {
      codeEl.classList.add('is-invalid');
      UI.toast('Enter a pairing code. Generate Code makes one.', 'error');
      return null;
    }
    return { port: portNum, code };
  }

  // The assistant settings are read by the tab that is connected (the one that may write), so a read-only tab cannot change them (see
  // Views.assistantCard). Said in plain words, with the control put back to what is stored; true when it refused.
  function assistantReadOnly(el, stored) {
    if (!DB.isReadOnly) return false;
    if (el && el.type === 'checkbox') el.checked = stored;
    UI.toast('This tab is read-only because the database is open in another tab. Change the assistant settings in the other tab.', 'error');
    return true;
  }

  function saveAssistantSettings() {
    if (assistantReadOnly(null)) return;
    if (!requireAdmin('change the assistant connection settings')) return;
    const fields = readAssistantFields();
    if (!fields) return;
    Bridge.saveSettings(fields);
    UI.toast('Connection settings saved');
    refresh();
  }

  // Turning the connection ON needs Admin Mode (owner's ruling A1: every Settings change does), here as well as in the dispatcher, because a
  // control switched back on from the page must do nothing. A connection that is already on keeps working when Admin Mode is turned off.
  function turnOnAssistant(el) {
    if (assistantReadOnly(el, Bridge.enabled())) return;
    if (!requireAdmin('turn on the assistant connection')) { if (el) el.checked = false; return; }
    const fields = readAssistantFields();
    if (!fields) { if (el) el.checked = false; return; }
    // A connection turned off for sending hidden characters (three times) comes back only through a person with Admin Mode (checked above),
    // and only then are the mark and the count cleared.
    if (Bridge.suspended()) Bridge.clearSuspension();
    Bridge.saveSettings(fields);
    Bridge.setEnabled(true);
    UI.toast('Assistant connection turned on');
    refresh();
  }

  // Turning it OFF is the safe action and is open to everyone.
  function turnOffAssistant(el) {
    if (assistantReadOnly(el, Bridge.enabled())) return;
    Bridge.setEnabled(false);
    UI.toast('Assistant connection turned off');
    refresh();
  }

  /* "Let the Assistant See Contact Details" (owner's ruling D1). Off by default: what the assistant reads goes
     to the company that runs it, so a person's email, mobile, Work ID, ORCID iD and Other ID are hidden from
     it until a person with Admin Mode says otherwise. Not a command (it is a Settings choice held in this
     browser's storage, like the connection switch), so Admin Mode is checked here as well as by the
     dispatcher; the rule itself, what is hidden and how, lives in the command layer. Turning it OFF is open
     to everyone. It applies to the next request, with no reconnecting. */
  async function allowAssistantContacts(el) {
    // The box shows what is STORED (off) until the confirmation is accepted, also behind the dialog.
    if (el) el.checked = false;
    if (assistantReadOnly(el, false)) return;
    if (!requireAdmin('let the assistant see contact details')) return;
    const yes = await UI.confirmModal(
      'Show Contact Details to the Assistant?',
      'The assistant will be able to read and search every person\u2019s email, mobile number, Work ID, ORCID iD and Other ID. Whatever it reads goes to the company that runs the assistant, and cannot be taken back. You can turn this off again at any time.',
      { danger: true, confirmText: 'Show Contact Details' }
    );
    // The dialog can outlive the switch: check again before anything is stored.
    if (!yes || !requireAdmin('let the assistant see contact details')) { refresh(); return; }
    Bridge.setContactsAllowed(true);
    UI.toast('The assistant can now see contact details');
    refresh();
  }

  function hideAssistantContacts() {
    if (assistantReadOnly(document.getElementById('assistant-contacts'), true)) return;
    Bridge.setContactsAllowed(false);
    UI.toast('Contact details are hidden from the assistant again');
    refresh();
  }

  /* "Let the Assistant Request Admin Changes" (owner's ruling A2). Off by default. Turning it on lets the assistant ASK for
     the changes that need Admin Mode; it opens nothing by itself. A request has Admin Mode only while this is on AND Admin
     Mode is on, and every change still waits for the person's Allow in the approval dialog (js/bridge.js). Not a command (a
     Settings choice held in this browser's storage, like the two switches above), so Admin Mode is checked here as well as by the
     dispatcher; turning it OFF is open to everyone. It applies to the next request, with no reconnecting. */
  async function allowAssistantAdmin(el) {
    // The box shows what is STORED (off) until the confirmation is accepted, also behind the dialog.
    if (el) el.checked = false;
    if (assistantReadOnly(el, false)) return;
    if (!requireAdmin('let the assistant request admin changes')) return;
    const yes = await UI.confirmModal(
      'Let the Assistant Request Admin Changes?',
      'The assistant will be able to ask for changes that need Admin Mode: adding, editing, retiring and deleting people, instruments, training records, grants and service entries; creating, archiving, restoring and duplicating projects; and billing decisions such as a manual discount or waiving a charge. Nothing happens until you press Allow in a dialog that shows that change, and it works only while Admin Mode is on. Settings, backups and clearing data stay closed to the assistant. You can turn this off again at any time.',
      { danger: true, confirmText: 'Allow Admin Requests' }
    );
    // The dialog can outlive the switch: check again before anything is stored.
    if (!yes || !requireAdmin('let the assistant request admin changes')) { refresh(); return; }
    Bridge.setAdminRequestsAllowed(true);
    UI.toast('The assistant can now request admin changes');
    refresh();
  }

  function stopAssistantAdmin() {
    if (assistantReadOnly(document.getElementById('assistant-admin'), true)) return;
    Bridge.setAdminRequestsAllowed(false);
    UI.toast('The assistant can no longer request admin changes');
    refresh();
  }

  /* ---------------- Device Sync (Settings card, top-bar indicator, conflict dialog) ----------------
     The engine (js/sync.js) holds every rule: when to check, what to send, what to receive, when to ask. This is the screen's half: it
     starts the engine in the one tab that may write, tells it when replacing the database is safe (the gate), draws the card, the
     indicator and the dialogs, and redraws the screen after a copy from another device was applied. Nothing here is visible, and
     nothing runs, unless a cloud storage is built in (Sync.status().available). Two are: a folder on the device (js/sync-folder.js, the
     default: the person's own file-sync program carries it between devices, and the app contacts no one) and Google Drive directly
     (js/sync-gdrive.js, phase 5 of the plan docs/plans/device-sync-architecture.md, only with the person's own Google Client ID), so the
     card is drawn in Settings; nothing talks to Google until a person with Admin Mode chooses it, saves a Google Client ID and clicks
     Set Up Device Sync (sign-in always starts from that click, or from Reconnect), and no folder is opened without a click either.
     Every text the engine hands over (a device name, the account, a message) came from another device, the provider or an error,
     and is escaped wherever it is drawn; a device name also has its hidden characters made visible (UI.visibleText).
     A passphrase is read from its box and handed to the engine, and is never logged, shown in a toast, stored or echoed. */

  // Test hook: a stand-in cloud storage, only when the page's harness set window.__CFT_TEST_HOOKS__ and handed an adapter over before
  // the scripts loaded (test/browser/sync.spec.js). Read once, when this file loads. Nothing in the app sets either.
  const SYNC_TEST_ADAPTER = (global.__CFT_TEST_HOOKS__ === true && global.__CFT_SYNC_TEST_ADAPTER__ && typeof global.__CFT_SYNC_TEST_ADAPTER__ === 'object')
    ? global.__CFT_SYNC_TEST_ADAPTER__ : null;
  let syncTestAdapterRegistered = false;
  let syncRunning = false;      // the engine was started in this tab (and the tab may write)
  let syncWired = false;
  let syncActionBusy = false;   // one sync action from the screen at a time
  let fileImports = 0;          // attachments being stored right now (their record is written before the file)
  let wholeDbActions = 0;       // Clear All Data, Restore Backup, Start Fresh, a sandbox reset running now
  let syncApplying = false;     // a received copy is being swapped in: the page takes no action until it is done (see onSyncApplying)
  let syncReplacing = false;    // "Use the Other Device's Data" is being carried out: the page takes no action until it is done (beginSyncReplacing)
  let syncApplyingFailsafe = null;
  // The last resort if a received copy never reports that it was stored or put back (it always does: every step of a replace has a
  // deadline). The page is then reloaded, which shows what is stored; it is never simply unblocked, which would let a person edit data
  // that a replace still running could put back.
  // (A test page, window.__CFT_TEST_HOOKS__, may shorten it with window.__CFT_SYNC_FAILSAFE_MS__.)
  const SYNC_APPLY_FAILSAFE_MS = (global.__CFT_TEST_HOOKS__ === true && Number(global.__CFT_SYNC_FAILSAFE_MS__) > 0) ? Number(global.__CFT_SYNC_FAILSAFE_MS__) : 10 * 60 * 1000;
  let syncPokeTimer = null;
  // A tab that has just opened can learn a moment later that another tab of the app was already open and is the one that saves (the
  // database's tab guard asks the other tabs). Sync waits that long before its first word to the cloud, so a second tab never syncs.
  const SYNC_TAB_SETTLE_MS = 300;
  const SYNC_BOOT_WAIT_MS = 3000;

  const syncStatus = () => (global.Sync ? Sync.status() : { available: false, enabled: false, state: 'off' });
  const syncOn = () => { const s = syncStatus(); return !!(s.available && s.enabled); };
  // The sentence the confirmations of Clear All Data and Restore Backup gain while this device syncs.
  function syncReachSentence() {
    return syncOn() ? ' This change will also reach the other devices that sync with this one.' : '';
  }
  // Clear All Data and Start Fresh never travel to the other devices (decided; the owner may reverse it): device sync is turned off on
  // this device first. The sentence their confirmations gain while this device syncs.
  function syncClearSentence() {
    return syncOn() ? ' Device Sync will be turned off on this device first, so this is not sent to your other devices: they and the cloud copy keep their data.' : '';
  }
  // Clears every record on this device, with the sync gate shut. While this device syncs, device sync is turned off first; if that is
  // refused, nothing is cleared and the person is told why (false). Throws what DB.clearAllData throws.
  async function clearAllDataHere() {
    return withWholeDb(async () => {
      if (syncOn()) {
        const r = await Sync.turnOff();
        if (!r || !r.ok) {
          UI.toast('Nothing was cleared: device sync could not be turned off on this device first. ' + ((r && r.message) || ''), 'error', 6000);
          return false;
        }
        paintSyncIndicator();
      }
      await DB.clearAllData();
      return true;
    });
  }
  const syncTourRunning = () => !!document.querySelector('.tour-blocker, .tour-bubble');
  // When a copy received from another device may replace the database: no dialog open (an Edit dialog would send back what it showed),
  // no tour, no command running, no attachment being stored. Otherwise the copy waits and the indicator says an update is ready.
  // The assistant connection counts too: from the moment it starts handling a change until that change has run (Bridge.busy), so a copy
  // is never applied between the person's Allow and the change it allowed. So does a whole-database action (Clear All Data, a restore).
  function syncGateOpen() {
    return !UI.topDim() && !syncTourRunning() && !commandBusy && fileImports === 0 && wholeDbActions === 0
      && !(global.Bridge && typeof Bridge.busy === 'function' && Bridge.busy());
  }
  // Runs a whole-database action (clear, restore, reset) with the gate shut, and pokes when it is done.
  async function withWholeDb(fn) {
    wholeDbActions += 1;
    try { return await fn(); } finally { wholeDbActions -= 1; pokeSync(); }
  }
  // Tells the engine that a waiting copy may be applicable now (a dialog closed, a command finished...). Cheap; batched to one call.
  function pokeSync() {
    if (!syncRunning || syncPokeTimer) return;
    syncPokeTimer = setTimeout(() => { syncPokeTimer = null; try { Sync.poke(); } catch (e) { console.error('Device sync', e); } }, 0);
  }
  const syncWait = (ms) => new Promise((r) => setTimeout(r, ms));

  function registerSyncTestAdapter() {
    if (!SYNC_TEST_ADAPTER || syncTestAdapterRegistered) return;
    syncTestAdapterRegistered = true;
    try { Sync.registerAdapter(SYNC_TEST_ADAPTER); } catch (e) { console.error('The test cloud storage could not be registered', e); }
  }

  // Starts the engine in this tab when it may: not the demo sandbox, not a read-only tab. At boot it waits for the first check (at most
  // SYNC_BOOT_WAIT_MS in all); when sync is not available or not turned on, nothing waits.
  async function startDeviceSync(opts) {
    if (!global.Sync || window.IS_DEMO) return;
    registerSyncTestAdapter();
    if (DB.isReadOnly) return;
    const atBoot = !!(opts && opts.atBoot);
    const t0 = Date.now();
    Sync.setGate(syncGateOpen);
    const started = Sync.start().then((s) => {
      if (DB.isReadOnly) { Sync.stop(); return null; }
      if (s && s.available) syncRunning = true;
      return s;
    }, (e) => { console.error('Device sync could not start', e); return null; });
    const s = await Promise.race([started, syncWait(SYNC_BOOT_WAIT_MS).then(() => null)]);
    if (!s || !s.available || !s.enabled) { paintSyncIndicator(); return; }
    await syncWait(SYNC_TAB_SETTLE_MS);
    if (DB.isReadOnly) { stopSyncHere(); return; }
    if (atBoot) {
      const left = SYNC_BOOT_WAIT_MS - (Date.now() - t0);
      if (left > 0) await Sync.checkAtBoot(left);
    } else {
      Sync.syncNow();
    }
    paintSyncIndicator();
  }

  function stopSyncHere() {
    syncRunning = false;
    try { Sync.stop(); } catch (e) { console.error('Device sync', e); }
    paintSyncIndicator();
  }

  // From onMultiTabState: a tab that may no longer write stops syncing (the engine also stops at its next step by itself); a tab that
  // has just become the one that writes starts.
  function onSyncTabChange(readOnly, opts) {
    if (!global.Sync || window.IS_DEMO) return;
    if (readOnly) {
      if (syncRunning) stopSyncHere();
      repaintSyncCard();
    } else if (opts && opts.promoted) {
      startDeviceSync({ atBoot: false }).then(() => { if (ctx.route === 'settings' && !UI.topDim()) refresh(); else repaintSyncCard(); });
    }
  }

  // Called once, after the shell is drawn.
  function wireDeviceSync() {
    if (syncWired || !global.Sync || window.IS_DEMO) return;
    syncWired = true;
    Sync.onChange(() => { paintSyncIndicator(); repaintSyncCard(); });
    if (typeof Sync.onApplying === 'function') Sync.onApplying(onSyncApplying);
    // The keyboard too: while a copy is swapped in only Escape (closing a dialog) gets through, and while this device's data is being
    // replaced at the person's choice only the keys of the one dialog that asks them about it (and Escape, which answers Cancel there).
    document.addEventListener('keydown', (e) => {
      if (!syncBlocked() || e.key === 'Escape') return;
      if (syncReplacing && !syncApplying && e.target && e.target.closest && e.target.closest('[data-sync-block-dialog]')) return;
      e.preventDefault(); e.stopImmediatePropagation();
    }, true);
    Sync.onApplied(afterSyncApplied);
    if (global.Bridge && typeof Bridge.onIdle === 'function') Bridge.onIdle(pokeSync);
    const check = () => { if (syncRunning && !document.hidden && syncOn()) Sync.syncNow(); };
    document.addEventListener('visibilitychange', check);
    global.addEventListener('online', check);
    setInterval(check, 60 * 1000);
    // A dialog closing and the tour ending both take an element off the page: that is when a waiting copy may be applied.
    new MutationObserver((records) => {
      for (const r of records) {
        for (const n of r.removedNodes) {
          if (n.classList && (n.classList.contains('modal-dim') || n.classList.contains('tour-blocker') || n.classList.contains('tour-bubble'))) { pokeSync(); return; }
        }
      }
    }).observe(document.body, { childList: true });
    paintSyncIndicator();
  }

  // A copy from another device replaced the database: draw the current screen again from it (a record shown here that the other device
  // removed falls back to its list, as a stale link does) and say so.
  // `info.ok` is false when the replace was put back: the data is what it was, and the person is told that nothing was changed.
  function afterSyncApplied(info) {
    endSyncApplying();
    if (!document.getElementById('view')) return;
    onHashChange();
    refreshTodayAgenda();
    // The person's own "Use the Other Device's Data" says how it ended itself (syncUseTheirs).
    if (syncReplacing) return;
    if (!info || info.ok !== true) {
      UI.toast('Changes from another device could not be stored on this device, so nothing was changed here. Sync tries again later.', 'error', 6000);
      return;
    }
    const name = typeof info.deviceName === 'string' && info.deviceName ? UI.visibleText(info.deviceName) : '';
    UI.toast(name ? `Updated with changes from ${name}.` : 'Updated with changes from another device.');
  }

  /* From the instant a received copy is swapped in (Sync.onApplying, called inside the swap) until the engine says it is stored or was
     put back (onApplied), what the page shows is no longer what the database holds. A thin overlay takes every pointer, and the click
     dispatcher and the keyboard ignore everything but closing a dialog, so nobody acts on it. It lasts exactly as long as the replace:
     onApplied always follows, because every step of a replace has a deadline (js/db.js). If it ever did not, the failsafe does NOT
     simply take the overlay down (a person could then edit data that the replace, still running, may put back): it reloads the page,
     which shows what is stored. */
  function onSyncApplying() {
    syncApplying = true;
    paintSyncBlock();
    clearTimeout(syncApplyingFailsafe);
    syncApplyingFailsafe = setTimeout(syncApplyingTooLong, SYNC_APPLY_FAILSAFE_MS);
  }
  function syncApplyingTooLong() {
    if (!syncApplying) return;
    const msg = document.querySelector('#sync-applying .sync-applying-msg');
    if (msg) msg.textContent = 'This is taking much longer than it should. The app reloads now to show what is stored on this device.';
    setTimeout(() => location.reload(), 3000);
  }
  function endSyncApplying() {
    syncApplying = false;
    clearTimeout(syncApplyingFailsafe);
    paintSyncBlock();
  }
  /* "Use the Other Device's Data": from the moment the person chooses it until the replace has finished or failed (whatever the outcome,
     a refusal included), the page takes no action, exactly as while a received copy is swapped in, and says "Replacing this device's
     data…". The one thing that can be answered meanwhile is the dialog about the backup file (marked data-sync-block-dialog, drawn above the
     overlay). Lifted in a `finally`, so nothing can leave it up; there is no timer that lifts it while the replace may still be running. */
  function beginSyncReplacing() { syncReplacing = true; paintSyncBlock(); }
  function endSyncReplacing() { syncReplacing = false; paintSyncBlock(); }
  function syncBlocked() { return syncApplying || syncReplacing; }
  // The overlay, shown while either holds, with the words of the one that started it.
  function paintSyncBlock() {
    let el = document.getElementById('sync-applying');
    if (!syncBlocked()) { if (el) el.remove(); return; }
    if (!el && document.body) {
      const wrap = document.createElement('div');
      wrap.innerHTML = '<div class="sync-applying" id="sync-applying" role="status" aria-live="polite"><span class="sync-applying-msg"></span></div>';
      el = wrap.firstElementChild;
      document.body.appendChild(el);
    }
    if (!el) return;
    el.dataset.reason = syncReplacing ? 'replacing' : 'applying';
    const msg = el.querySelector('.sync-applying-msg');
    const text = syncReplacing ? 'Replacing this device\u2019s data\u2026' : 'Updating with changes from another device\u2026';
    if (msg && msg.textContent !== text && !/longer than it should/.test(msg.textContent)) msg.textContent = text;
  }
  // Whether a click is held back: while a copy is swapped in, everything but closing a dialog; while this device's data is being
  // replaced at the person's choice, everything outside the backup dialog.
  function syncBlocks(act, target) {
    if (syncApplying) return act !== 'close';
    if (syncReplacing) return !(target && target.closest && target.closest('[data-sync-block-dialog]'));
    return false;
  }

  /* The indicator beside the saved dot: drawn only while this tab syncs. It never flickers on the minute's check: a check that only
     looks keeps the state it had (the engine reports "syncing" only while it sends or receives). */
  const SYNC_LABELS = { synced: 'Synced', syncing: 'Syncing', offline: 'Offline', 'needs-sign-in': 'Reconnect to Sync', 'update-ready': 'Update Ready' };
  function paintSyncIndicator() {
    const dot = document.getElementById('saved-state');
    if (!dot) return;
    let el = document.getElementById('sync-indicator');
    const s = syncStatus();
    if (!(syncRunning && s.available && s.enabled && s.state !== 'off' && !DB.isReadOnly)) { if (el) el.remove(); return; }
    if (!el) {
      const wrap = document.createElement('span');
      wrap.innerHTML = '<button type="button" class="sync-indicator" id="sync-indicator" data-act="sync-indicator"><span class="dot" aria-hidden="true"></span><span class="txt"></span></button>';
      el = wrap.firstElementChild;
      dot.parentNode.insertBefore(el, dot);
    }
    // While files move the indicator says how far along they are ("Receiving 3 of 12 · About 2 min Left"), whatever the state.
    const moving = s.progress ? Views.syncProgressLabel(s.progress) : '';
    // A folder that another program fills, waiting until it has stayed the same before anything is asked (js/sync.js).
    const waiting = s.state === 'synced' && s.waiting === 'arriving' ? 'Waiting for Files' : '';
    const label = moving || waiting || SYNC_LABELS[s.state] || 'Needs Attention';
    el.dataset.state = s.state;
    if (moving) el.dataset.progress = s.progress.direction === 'sending' ? 'sending' : 'receiving'; else delete el.dataset.progress;
    const txt = el.querySelector('.txt');
    if (txt.textContent !== label) {
      // The time left in a span of its own, which a phone's narrow top bar leaves out (css: .sync-left).
      const left = moving ? Views.syncTimeLeftLabel(s.progress.secondsLeft) : '';
      const tail = left ? ' · ' + left : '';
      txt.textContent = tail && label.endsWith(tail) ? label.slice(0, -tail.length) : label;
      if (tail && label.endsWith(tail)) {
        const span = document.createElement('span');
        span.className = 'sync-left';
        span.textContent = tail;
        txt.appendChild(span);
      }
    }
    el.title = s.state === 'needs-sign-in' && s.adapterId === 'folder' && s.error && s.error.code === 'place-gone' ? 'The sync folder cannot be found. Click to choose it again.'
      : s.state === 'needs-sign-in' && s.adapterId === 'folder' ? 'The sync folder needs your permission again. Click to reconnect.'
      : s.state === 'needs-sign-in' ? 'Signed out of ' + Views.syncStorageName(s) + '. Click to reconnect.'
      : (moving ? Views.syncProgressText(s.progress) : (Views.syncStateText(s) || 'Device sync')) + ' Click for Device Sync in Settings.';
  }

  function syncIndicatorClicked() {
    if (syncStatus().state === 'needs-sign-in') return syncReconnect();
    route('settings');
    const card = document.getElementById('device-sync-card');
    if (card && card.scrollIntoView) card.scrollIntoView({ block: 'center' });
  }

  // The card drawn again from the engine's status. When only its status area differs (progress moving, up to four times a second),
  // only that area is drawn again: the buttons stay the same elements, so one that has the focus keeps it, and nothing else on the
  // screen is touched. The one box a person types in (the Google Client ID, while sync is not set up) keeps what was typed and its focus.
  function repaintSyncCard() {
    const card = document.getElementById('device-sync-card');
    if (!card) return;
    const wrap = document.createElement('div');
    wrap.innerHTML = Views.deviceSyncCard();
    const next = wrap.firstElementChild;
    if (!next) { card.remove(); return; }
    const area = card.querySelector('#sync-status-area');
    const nextArea = next.querySelector('#sync-status-area');
    if (area && nextArea) {
      if (area.innerHTML === nextArea.innerHTML && card.isEqualNode(next)) return;
      const rest = (el) => { const c = el.cloneNode(true); c.querySelector('#sync-status-area').innerHTML = ''; return c; };
      if (rest(card).isEqualNode(rest(next))) { area.innerHTML = nextArea.innerHTML; return; }
    }
    if (card.isEqualNode(next)) return;
    const typed = card.querySelector('#sync-gdrive-client-id');
    const nextBox = next.querySelector('#sync-gdrive-client-id');
    const focused = !!typed && document.activeElement === typed;
    if (typed && nextBox && !nextBox.disabled) nextBox.value = typed.value;
    card.replaceWith(next);
    if (focused && nextBox) nextBox.focus();
  }

  /* The Google Client ID (Settings, Device Sync card, while sync is not set up). Facility configuration, so saving it needs Admin
     Mode (here as well as in the dispatcher: a Save switched back on from the page must do nothing). The text is checked by the one
     rule, Views.googleClientIdProblem, which the Google Drive connection also applies to what it reads back. Saved in this browser's
     storage (UI.storage, namespaced like every key); it is not synced: each device saves its own. */
  function saveGoogleClientId() {
    if (syncReadOnly()) return;
    if (!requireAdmin('change the Google Client ID')) return;
    const el = document.getElementById('sync-gdrive-client-id');
    if (!el) return;
    const problem = Views.googleClientIdProblem(el.value);
    if (problem) { el.classList.add('is-invalid'); UI.toast(problem, 'error'); return; }
    el.classList.remove('is-invalid');
    UI.storage.setItem(Views.GOOGLE_CLIENT_ID_KEY, el.value.trim());
    UI.toast('Google Client ID saved. Set Up Device Sync can now sign in to Google.');
    refresh();
  }

  /* The choice of connection on the Device Sync card (Use a Folder, Use Google Drive Directly), while this device does not sync. It
     only changes what the card shows and what Set Up Device Sync uses, so it needs no Admin Mode; it is remembered in this browser
     (not synced). A connection this browser cannot use is never chosen (its radio button is disabled; one switched back on from the
     page is ignored here). */
  function syncChoose(el) {
    if (!el || syncReadOnly()) return;
    const offered = global.Sync && typeof Sync.adapters === 'function' ? Sync.adapters() : [];
    const a = offered.find((x) => x.id === el.value);
    if (!a || a.unavailable || syncStatus().enabled) { repaintSyncCard(); return; }
    UI.storage.setItem(Views.SYNC_CONNECTION_KEY, a.id);
    repaintSyncCard();
  }

  // A read-only tab does not sync: every action says so (its controls are drawn disabled; this is for one switched back on).
  function syncReadOnly() {
    if (!DB.isReadOnly) return false;
    UI.toast('This tab is read-only because the database is open in another tab. Device sync runs in that tab.', 'error');
    return true;
  }
  function syncNotHere() {
    if (syncReadOnly()) return true;
    if (!syncRunning || !syncStatus().available) { UI.toast('Device sync is not available here.', 'error'); return true; }
    return false;
  }

  // Runs one engine action with the dialog's buttons disabled; resolves to its answer, or null when another is still running (and the
  // person is told so: a click is never silently ignored).
  const SYNC_BUSY_SAYS = 'Another Device Sync action is still running (a sign-in window may be open). Wait for it to finish, then try again.';
  async function syncAction(m, fn) {
    if (syncActionBusy) { UI.toast(SYNC_BUSY_SAYS, 'error'); return null; }
    syncActionBusy = true;
    const buttons = m ? [...m.querySelectorAll('.foot .btn')] : [];
    const was = buttons.map((b) => b.disabled);
    buttons.forEach((b) => { b.disabled = true; });
    try { return await fn(); } finally {
      syncActionBusy = false;
      buttons.forEach((b, i) => { b.disabled = was[i]; });
    }
  }

  // What happens after an action the person started, when the engine found a difference it cannot settle alone.
  function afterSyncAction(res) {
    if (res && res.state === 'conflict') {
      if (isAdminMode()) openSyncConflictDialog();
      else UI.toast('This device and another device both changed the data. Turn on Admin Mode to choose which to keep.', 'error');
    }
  }

  async function syncNowClicked() {
    if (syncNotHere()) return;
    const s = await Sync.syncNow();
    if (s.state === 'conflict') return afterSyncAction(s);
    if (s.state === 'synced') UI.toast('Up to date.');
    else UI.toast(Views.syncStateText(s), ['offline', 'needs-sign-in', 'error', 'needs-rejoin', 'needs-app-update'].includes(s.state) ? 'error' : 'success');
  }

  async function syncReconnect() {
    if (syncNotHere()) return;
    const r = await syncAction(null, () => Sync.reconnect());
    if (!r) return;
    if (r.ok) { UI.toast('Reconnected to ' + Views.syncStorageName(Sync.status()) + '.'); afterSyncAction(r); }
    else UI.toast(r.message || 'Could not reconnect. Try again.', 'error');
  }

  // A copy written by a newer version of the app is applied only by a newer app: reloading fetches it.
  function syncReload() { location.reload(); }

  async function syncTurnOff() {
    if (syncNotHere()) return;
    const yes = await UI.confirmModal('Turn Off Device Sync?',
      'This device stops syncing. The data on this device stays as it is, and so does the copy in the cloud storage, which the other devices keep syncing with. To sync this device again later, join with the passphrase.',
      { confirmText: 'Turn Off' });
    if (!yes) return;
    // Turning off is never refused because another action is running (a sign-in window left open, say): the engine stops that action at
    // its next step and turns off as soon as it has ended. The person is told why it may take a moment.
    if (syncActionBusy) UI.toast('Device sync is turned off as soon as the action under way has ended. If a sign-in window is still open, close it.', 'success', 6000);
    const r = await Sync.turnOff();
    if (!r || !r.ok) { UI.toast((r && r.message) || 'Device sync could not be turned off.', 'error'); return; }
    UI.toast('Device sync is turned off on this device.');
    refresh();
  }

  /* ---- Setting up, joining, the passphrase ---- */
  const SYNC_FORGOTTEN = 'The passphrase cannot be recovered: without it nobody, not even this app, can open the copy in the cloud storage. If it is forgotten, sync has to be set up again from one device. Each device keeps its own data whatever happens to the cloud copy.';
  const syncMin = () => (global.Sync && Sync.MIN_PASSPHRASE_LENGTH) || 12;
  function syncPassField(id, label) {
    return `<div class="field"><label for="${id}">${label}</label><input class="input" id="${id}" type="password" autocomplete="new-password" spellcheck="false" data-sync-pass /></div>`;
  }
  const syncShowToggle = () => `<button type="button" class="btn btn-secondary btn-sm" data-act="sync-pass-toggle" aria-pressed="false">${ic('eye')} <span>Show</span></button>`;
  const syncNameField = () => '<div class="field"><label for="sync-device-name">This Device’s Name</label><input class="input" id="sync-device-name" maxlength="60" autocomplete="off" placeholder="e.g. Office PC or Lab Tablet" /></div>';

  function toggleSyncPassphrases(el) {
    const m = el && el.closest('.modal');
    if (!m) return;
    const show = el.getAttribute('aria-pressed') !== 'true';
    m.querySelectorAll('[data-sync-pass]').forEach((i) => { i.type = show ? 'text' : 'password'; });
    el.setAttribute('aria-pressed', show ? 'true' : 'false');
    const label = el.querySelector('span');
    if (label) label.textContent = show ? 'Hide' : 'Show';
  }

  // Reads a new passphrase and its repetition from the dialog; null (with the box marked and a toast) when they will not do.
  function readNewSyncPassphrase(m, id, againId) {
    const a = m.querySelector('#' + id); const b = m.querySelector('#' + againId);
    if (Array.from(a.value).length < syncMin()) { a.classList.add('is-invalid'); UI.toast(`A passphrase needs at least ${syncMin()} characters.`, 'error'); return null; }
    if (a.value !== b.value) { b.classList.add('is-invalid'); UI.toast('The two passphrases are not the same.', 'error'); return null; }
    return a.value;
  }
  function readSyncDeviceName(m) {
    const el = m.querySelector('#sync-device-name');
    const v = el.value.trim();
    if (!v) { el.classList.add('is-invalid'); UI.toast('Name this device, so the other devices can tell where a change came from.', 'error'); return null; }
    return v;
  }
  // A refusal from the engine, said as a toast, with the box it is about marked.
  function syncRefused(m, r, passId) {
    UI.toast(r.message || 'Device sync could not do that.', 'error');
    if (passId && (r.code === 'weak-passphrase' || r.code === 'wrong-passphrase' || r.code === 'invalid-passphrase')) {
      const el = m && m.querySelector('#' + passId);
      if (el) el.classList.add('is-invalid');
    }
  }

  // Set Up (and Join Again): sign in to the cloud storage first, then offer to start the synced copy or to join the one that is there.
  async function startSyncSetup() {
    if (!requireAdmin('set up or join device sync')) return;
    if (syncNotHere()) return;
    // The connection the card shows: the one this device syncs through, or the one chosen on the card (the folder by default).
    const connection = Views.syncChosenConnection(syncStatus());
    const r = await syncAction(null, () => Sync.connect(connection));
    if (!r) return;
    if (!r.ok) { UI.toast(r.message || 'Could not reach the cloud storage.', 'error'); return; }
    // A device that was already syncing and finds no synced copy is most likely signed in to another account (another account's
    // folder is empty). Starting a copy here would begin a second history the other devices never see, so it is not offered: the
    // person is told to check the account, and a new start from this device goes through Reset Cloud Copy, which asks first.
    if (!r.vaultExists && syncStatus().enabled) {
      if (syncStatus().adapterId === 'folder') UI.toast(SYNC_NO_COPY_FOLDER_SAYS, 'error', 10000);
      else UI.toast(SYNC_NO_COPY_SAYS + (r.account ? ' (Signed in now as ' + UI.visibleText(r.account) + '.)' : ''), 'error', 10000);
      return;
    }
    if (r.vaultExists) openSyncJoinDialog(r.account); else openSyncCreateDialog(r.account);
  }
  const SYNC_NO_COPY_SAYS = 'This cloud storage holds no synced copy, so there is nothing to join. First check that you signed in with the same account as before: if not, click Reconnect and choose that account. To start the synced copy again from this device’s data, use Reset Cloud Copy.';
  const SYNC_NO_COPY_FOLDER_SAYS = 'This folder holds no synced copy, so there is nothing to join. If Device Sync was set up on another device a moment ago, its files may still be arriving: wait a few minutes and try again. To start the synced copy again from this device’s data, use Reset Cloud Copy.';
  // The account the person signed in to, named in the Set Up and Join dialogs, so a wrong one is seen before anything is created.
  // For the folder connection, the folder that was chosen.
  function syncAccountLine(account) {
    if (Sync.status().adapterId === 'folder') {
      return account
        ? `<p class="mt-0 mb-0" id="sync-signed-in-as">The folder chosen is <strong>${esc(UI.visibleText(account))}</strong>. If that is not the folder your devices are to share, click Cancel and choose again.</p>`
        : `<p class="mt-0 mb-0" id="sync-signed-in-as">The name of the folder chosen could not be read. Make sure it is the folder your devices are to share before you go on.</p>`;
    }
    const where = esc(Views.syncStorageName(Sync.status()));
    return account
      ? `<p class="mt-0 mb-0" id="sync-signed-in-as">Signed in to ${where} as <strong>${esc(UI.visibleText(account))}</strong>. If that is not the account your devices are to share, click Cancel and sign in again with the right one.</p>`
      : `<p class="mt-0 mb-0" id="sync-signed-in-as">The account you signed in to could not be read. Make sure it is the one your devices are to share before you go on.</p>`;
  }

  function openSyncCreateDialog(account) {
    UI.openModal(`
      <div class="head"><span class="modal-title">${ic('layers')} Set Up Device Sync</span></div>
      <div class="body"><div class="stack" id="sync-setup-form">
        ${syncAccountLine(account)}
        <p class="mt-0 mb-0">Your cloud storage holds no synced copy yet, so this device starts one with its data. Then click Set Up Device Sync on each other device and type the same passphrase: the app opens the Join dialog by itself.</p>
        ${Sync.status().adapterId === 'folder' ? `<p class="mt-0 mb-0" id="sync-folder-empty-note">${esc(SYNC_FOLDER_EMPTY_SAYS)}</p>` : ''}
        ${syncNameField()}
        ${syncPassField('sync-pass', 'Passphrase')}
        ${syncPassField('sync-pass-again', 'Repeat Passphrase')}
        <div class="row" style="gap:8px;align-items:center"><span class="faint small grow">At least ${syncMin()} characters. A few unrelated words are easy to remember and hard to guess.</span>${syncShowToggle()}</div>
        <div class="admin-hint mb-0" id="sync-forgotten">${esc(SYNC_FORGOTTEN)}</div>
      </div></div>
      <div class="foot">
        <button class="btn btn-secondary" data-act="close">Cancel</button>
        <button class="btn btn-primary" data-act="sync-setup-save">Set Up Device Sync</button>
      </div>`, (m) => { const i = m.querySelector('#sync-device-name'); if (i) i.focus(); });
  }

  // The folder connection: an empty folder on this device may only mean that the other device's files have not arrived yet.
  const SYNC_FOLDER_EMPTY_SAYS = 'This folder holds no synced copy yet. If Device Sync is already set up on another device, click Cancel: its files have not reached this folder yet. Wait until the folder holds them (a file whose name starts with “key-”), then click Set Up Device Sync again.';

  async function syncSetUpSave() {
    if (!requireAdmin('set up or join device sync')) return;
    if (syncNotHere()) return;
    const m = UI.topModal();
    if (!m || !m.querySelector('#sync-setup-form')) return;
    const deviceName = readSyncDeviceName(m);
    if (deviceName === null) return;
    const passphrase = readNewSyncPassphrase(m, 'sync-pass', 'sync-pass-again');
    if (passphrase === null) return;
    const r = await syncAction(m, () => Sync.setUp({ passphrase, deviceName }));
    if (!r) return;
    if (!r.ok) { syncRefused(m, r, 'sync-pass'); return; }
    UI.closeDim(m.closest('.modal-dim'));
    UI.toast('Device sync is set up on this device.');
    refresh();
    afterSyncAction(r);
  }

  function openSyncJoinDialog(account) {
    UI.openModal(`
      <div class="head"><span class="modal-title">${ic('layers')} Join Device Sync</span></div>
      <div class="body"><div class="stack" id="sync-join-form">
        ${syncAccountLine(account)}
        <p class="mt-0 mb-0">Your cloud storage already holds a synced copy. Type the passphrase that was chosen when sync was set up. If this device already holds data of its own, you are asked which data to keep.</p>
        ${syncNameField()}
        ${syncPassField('sync-join-pass', 'Passphrase')}
        <div class="row" style="justify-content:flex-end">${syncShowToggle()}</div>
      </div></div>
      <div class="foot">
        <button class="btn btn-secondary" data-act="close">Cancel</button>
        <button class="btn btn-primary" data-act="sync-join-save">Join Device Sync</button>
      </div>`, (m) => { const i = m.querySelector('#sync-device-name'); if (i) i.focus(); });
  }

  async function syncJoinSave() {
    if (!requireAdmin('set up or join device sync')) return;
    if (syncNotHere()) return;
    const m = UI.topModal();
    if (!m || !m.querySelector('#sync-join-form')) return;
    const deviceName = readSyncDeviceName(m);
    if (deviceName === null) return;
    const passEl = m.querySelector('#sync-join-pass');
    if (!passEl.value) { passEl.classList.add('is-invalid'); UI.toast('Type the passphrase.', 'error'); return; }
    const passphrase = passEl.value;
    const r = await syncAction(m, () => Sync.join({ passphrase, deviceName }));
    if (!r) return;
    if (!r.ok) { syncRefused(m, r, 'sync-join-pass'); return; }
    UI.closeDim(m.closest('.modal-dim'));
    UI.toast('This device has joined device sync.');
    refresh();
    afterSyncAction(r);
  }

  function openSyncPassphraseDialog() {
    if (!requireAdmin('change the sync passphrase')) return;
    if (syncNotHere()) return;
    UI.openModal(`
      <div class="head"><span class="modal-title">${ic('edit')} Change Passphrase</span></div>
      <div class="body"><div class="stack" id="sync-passphrase-form">
        <p class="mt-0 mb-0">Every device that already syncs carries on without typing it again. A device that joins later needs the new passphrase; the old one stops working.</p>
        <p class="mt-0 mb-0 faint small" id="sync-passphrase-limits">Changing the passphrase does not lock out someone who knew the old one and kept an old copy of the cloud folder: the data stays scrambled with the same keys. Reset Cloud Copy does lock them out.</p>
        <div class="field"><label for="sync-old-pass">Current Passphrase</label><input class="input" id="sync-old-pass" type="password" autocomplete="current-password" spellcheck="false" data-sync-pass /></div>
        ${syncPassField('sync-new-pass', 'New Passphrase')}
        ${syncPassField('sync-new-pass-again', 'Repeat New Passphrase')}
        <div class="row" style="gap:8px;align-items:center"><span class="faint small grow">At least ${syncMin()} characters.</span>${syncShowToggle()}</div>
        <div class="admin-hint mb-0">${esc(SYNC_FORGOTTEN)}</div>
      </div></div>
      <div class="foot">
        <button class="btn btn-secondary" data-act="close">Cancel</button>
        <button class="btn btn-primary" data-act="sync-passphrase-save">Change Passphrase</button>
      </div>`);
  }

  async function syncPassphraseSave() {
    if (!requireAdmin('change the sync passphrase')) return;
    if (syncNotHere()) return;
    const m = UI.topModal();
    if (!m || !m.querySelector('#sync-passphrase-form')) return;
    const oldEl = m.querySelector('#sync-old-pass');
    if (!oldEl.value) { oldEl.classList.add('is-invalid'); UI.toast('Type the current passphrase.', 'error'); return; }
    const oldPassphrase = oldEl.value;
    const passphrase = readNewSyncPassphrase(m, 'sync-new-pass', 'sync-new-pass-again');
    if (passphrase === null) return;
    const r = await syncAction(m, () => Sync.changePassphrase(oldPassphrase, passphrase));
    if (!r) return;
    if (!r.ok) { syncRefused(m, r, r.code === 'wrong-passphrase' ? 'sync-old-pass' : 'sync-new-pass'); return; }
    UI.closeDim(m.closest('.modal-dim'));
    UI.toast('The passphrase is changed.');
    refresh();
  }

  // Reset Cloud Copy: a danger dialog (the red button is Cancel) that also asks for the new passphrase.
  function openSyncResetDialog() {
    if (!requireAdmin('reset the cloud copy')) return;
    if (syncNotHere()) return;
    UI.openModal(`
      <div class="head"><span class="modal-title">${ic('alert')} Reset the Cloud Copy?</span></div>
      <div class="body"><div class="stack" id="sync-reset-form">
        <p class="mt-0 mb-0">This deletes every synced copy and attached file in the cloud storage and starts again from this device’s data, under a new passphrase. Every other device stops syncing until it joins again with the new passphrase. The data on each device is not touched. This cannot be undone.</p>
        ${syncPassField('sync-reset-pass', 'New Passphrase')}
        ${syncPassField('sync-reset-pass-again', 'Repeat New Passphrase')}
        <div class="row" style="gap:8px;align-items:center"><span class="faint small grow">At least ${syncMin()} characters.</span>${syncShowToggle()}</div>
        <div class="admin-hint mb-0">${esc(SYNC_FORGOTTEN)}</div>
      </div></div>
      <div class="foot">
        <button class="btn btn-danger" data-act="close">Cancel</button>
        <button class="btn btn-secondary" data-act="sync-reset-save">Reset Cloud Copy</button>
      </div>`);
  }

  async function syncResetSave() {
    if (!requireAdmin('reset the cloud copy')) return;
    if (syncNotHere()) return;
    const m = UI.topModal();
    if (!m || !m.querySelector('#sync-reset-form')) return;
    const passphrase = readNewSyncPassphrase(m, 'sync-reset-pass', 'sync-reset-pass-again');
    if (passphrase === null) return;
    const r = await syncAction(m, () => Sync.resetCloud({ passphrase }));
    if (!r) return;
    if (!r.ok) { syncRefused(m, r, 'sync-reset-pass'); return; }
    UI.closeDim(m.closest('.modal-dim'));
    UI.toast('The cloud copy was started again from this device’s data. Join again on each other device with the new passphrase.', 'success', 6000);
    // The new copy is in force but some old files are still there: a plain note, not a failure (the next check removes them).
    if (r.warning === 'cleanup-pending') UI.toast(r.message || 'Some old files in the cloud storage could not be removed yet. The next check removes them.', 'success', 8000);
    refresh();
  }

  /* ---- The conflict dialog ----
     One side for this device (none when it holds nothing the newest copies lack) and one side for EVERY newest copy another device sent,
     newest first, each with its own button. With one other device the buttons sit in the footer; with more, each side carries its own.
     Using another device's copy always downloads a backup of this device's data first. */
  const SYNC_REASONS = {
    'both-changed': 'This device and another device both changed the data since they last matched.',
    fork: 'Two or more devices sent their changes to the cloud storage at the same moment.',
    unrelated: 'This device holds data that did not come from the synced copy (it was entered or restored here before joining, for example).',
    'rolled-back': 'The copy this device last matched is no longer in the cloud storage: the cloud copy may have been put back to an earlier state.',
    'base-missing': 'The copy this device last matched is no longer in the cloud storage (it may have been removed there by hand).',
    unreadable: 'The newest copy in the cloud storage cannot be read on this device. Keeping this device’s data replaces it.',
    'would-empty': 'The other device’s data was cleared. Using it would clear this device too.',
  };
  const SYNC_MINE_NONE = 'This device holds nothing that the newest copies lack (its data is an older state of one of them), so there is nothing of its own to keep. Choose which copy to use.';
  const SYNC_COUNTS = [['Projects', 'projects'], ['People', 'people'], ['Instruments', 'instruments'], ['Bookings', 'meetings'], ['Milestones', 'milestones']];
  function syncSideRows(side, whenLabel, when) {
    const rows = [['Device', side && side.deviceName ? esc(UI.visibleText(side.deviceName)) : '<span class="faint">Unnamed device</span>']];
    rows.push([whenLabel, when ? esc(when) : '<span class="faint">Not known</span>']);
    const counts = side && side.counts;
    for (const [label, key] of SYNC_COUNTS) rows.push([label, counts && counts[key] != null ? esc(String(counts[key])) : '<span class="faint">Not known</span>']);
    rows.push(['Newest Booking', side && side.newestBooking ? esc(side.newestBooking) : '<span class="faint">None</span>']);
    return rows.map(([k, v]) => `<div class="ar-row"><div class="ar-k">${k}</div><div class="ar-v" data-sync-row="${esc(k)}">${v}</div></div>`).join('');
  }
  // Why a copy cannot be used, or '' when it can.
  function syncCopyBlocked(o) {
    if (!o) return 'There is no other copy to use.';
    if (o.needsAppUpdate) return 'This copy was made by a newer version of the app. Reload this device to update it first.';
    if (o.unreadable) return 'This copy cannot be opened on this device.';
    return '';
  }
  const syncLocal = (at) => { const d = new Date(at); return at && !isNaN(d.getTime()) ? d.toLocaleString() : ''; };
  const syncOthers = (c) => (Array.isArray(c.others) ? c.others : (c.theirs ? [c.theirs] : []));

  function openSyncConflictDialog() {
    if (!requireAdmin('choose which synced data to keep')) return;
    if (syncNotHere()) return;
    const s = syncStatus();
    if (s.state !== 'conflict' || !s.conflict) { UI.toast('There is nothing to decide right now.', 'error'); return; }
    const c = s.conflict;
    const others = syncOthers(c);
    const old = document.getElementById('sync-conflict');
    if (old) UI.closeDim(old.closest('.modal-dim'));
    const what = 'choose which synced data to keep';
    const one = others.length <= 1;
    const useButton = (o, label) => {
      const blocked = syncCopyBlocked(o);
      const attrs = blocked ? ` disabled data-sync-blocked title="${esc(blocked)}"` : gateTip(what, 'Download a backup of this device’s data, then replace it with this copy');
      return `<button class="btn btn-secondary${one ? '' : ' btn-sm'}" data-act="sync-use-theirs" data-id="${esc(o ? o.id : '')}"${attrs}>${label}</button>`;
    };
    const sides = [];
    if (c.mine) sides.push(`<div class="sync-side" id="sync-side-mine"><div style="font-weight:600" class="mb-8">This Device</div><div class="ar-list">${syncSideRows(c.mine, 'Last Synced', syncLocal(s.lastSyncedAt))}</div></div>`);
    others.forEach((o, i) => {
      const blocked = syncCopyBlocked(o);
      const head = one ? 'The Other Device' : `Other Device ${i + 1}`;
      const name = o.deviceName ? esc(UI.visibleText(o.deviceName)) : 'an Unnamed Device';
      sides.push(`<div class="sync-side sync-side-other" id="${i === 0 ? 'sync-side-theirs' : 'sync-side-other-' + (i + 1)}" data-sync-copy="${esc(o.id)}">`
        + `<div style="font-weight:600" class="mb-8">${head}</div><div class="ar-list">${syncSideRows(o, 'Sent', syncLocal(o.at))}</div>`
        + (blocked ? `<div class="admin-hint mb-0 mt-8" data-sync-blocked-note>${esc(blocked)}</div>` : '')
        + (one ? '' : `<div class="mt-8">${useButton(o, `Use the Data of ${name}`)}</div>`)
        + '</div>');
    });
    const explain = (c.mine ? 'Keeping this device’s data sends it to the cloud storage, and the other devices take it at their next check: their own changes since they last matched are replaced. ' : '')
      + 'Using another device’s data replaces this device’s data; a backup file of this device’s data is downloaded first.';
    const keep = c.mine ? `<button class="btn btn-secondary" data-act="sync-keep-mine"${gateTip(what, 'Send this device’s data to the cloud storage; the other devices receive it')}>Keep This Device’s Data</button>` : '';
    UI.openModal(`
      <div class="head"><span class="modal-title">${ic('alert')} Choose Which Data to Keep</span></div>
      <div class="body"><div class="stack" id="sync-conflict" data-reason="${esc(c.reason)}">
        <p class="mt-0 mb-0" id="sync-conflict-reason">${esc(SYNC_REASONS[c.reason] || 'This device and the cloud storage hold different data.')} Nothing is changed until you choose.</p>
        ${c.arriving ? `<p class="mt-0 mb-0 admin-hint" id="sync-conflict-arriving">${esc(SYNC_STILL_ARRIVING)}</p>` : ''}
        ${c.mine ? '' : `<p class="mt-0 mb-0" id="sync-mine-none">${esc(SYNC_MINE_NONE)}</p>`}
        <div class="sync-sides${sides.length > 2 ? ' many' : ''}">${sides.join('')}</div>
        <div class="faint small">${explain}</div>
      </div></div>
      <div class="foot">
        <button class="btn btn-danger" data-act="close">Cancel</button>
        ${keep}
        ${one && others[0] ? useButton(others[0], 'Use the Other Device’s Data') : ''}
      </div>`, (m) => { if (sides.length > 2) m.classList.add('sync-conflict-wide'); });
  }

  // The question was asked because the sync folder kept changing for an hour, not because it stayed the same (js/sync.js, THE WAIT
  // HAS AN END): the person is told that the other side may not be complete yet.
  const SYNC_STILL_ARRIVING = 'The sync folder kept changing for an hour, so files from another device may still be arriving and the other side may not be complete yet. If you are not sure, click Cancel and choose later: the question stays until you answer it.';

  async function syncKeepMine() {
    if (!requireAdmin('choose which synced data to keep')) return;
    if (syncNotHere()) return;
    const m = UI.topModal();
    const r = await syncAction(m, () => Sync.resolveConflict('mine'));
    if (!r) return;
    if (m) { const dim = m.closest('.modal-dim'); if (dim && dim.isConnected) UI.closeDim(dim); }
    // "Sent" only when the copy that keeps this device's data reached the cloud storage now; otherwise the answer is on record and the
    // copy goes up later, and the person is told when.
    const said = r.sent ? 'This device’s data is kept and sent to the other devices.'
      : r.state === 'needs-sign-in' ? 'This device’s data is kept. It is sent to the other devices after you reconnect.'
      : 'This device’s data is kept. It is sent to the other devices as soon as the cloud storage can be reached again.';
    afterSyncResolve(r, said);
  }

  // "Use" on one of the other devices' copies (its id is on the button).
  async function syncUseTheirs(el) {
    if (!requireAdmin('choose which synced data to keep')) return;
    if (syncNotHere()) return;
    const s = syncStatus();
    if (s.state !== 'conflict' || !s.conflict) { UI.toast('There is nothing to decide right now.', 'error'); return; }
    const others = syncOthers(s.conflict);
    const id = el && el.dataset ? el.dataset.id : '';
    const pick = id ? others.find((o) => o.id === id) : others[0];
    if (!pick) { UI.toast('That copy is not one of the choices any more. Look at the choices again.', 'error'); openSyncConflictDialog(); return; }
    const blocked = syncCopyBlocked(pick);
    if (blocked) { UI.toast(blocked, 'error'); return; }
    if (syncActionBusy) { UI.toast(SYNC_BUSY_SAYS, 'error'); return; }
    syncActionBusy = true;
    // From this click until the replace has finished or failed the page takes no action (beginSyncReplacing): a change made meanwhile
    // would be in no backup, and a dialog opened meanwhile would have its data replaced under it. No dialog stays open over it.
    UI.closeAllModals();
    beginSyncReplacing();
    let r = null;
    try {
      r = await useTheirsNow(pick);
    } finally {
      endSyncReplacing();
      syncActionBusy = false;
      pokeSync();
    }
    if (r) afterSyncResolve(r, 'This device now holds the data of ' + (pick.deviceName ? UI.visibleText(pick.deviceName) : 'the other device') + '.');
    else if (syncStatus().state === 'conflict') refresh();
  }
  /* The steps of "Use the Other Device's Data", with the page already blocked. Resolves to the engine's answer, or null when nothing was
     done (the person is told why). In this order:
       1. Save what is waiting, so the backup file and the save counter describe the same data.
       2. Take the backup file of this device's data: exactly the data that is about to be replaced, since nothing can change it now.
       3. Ask the person to make sure they have it (a page cannot learn whether the browser saved a download), with Download Again.
          Nothing is replaced without their yes.
       4. Ask the engine. It replaces the data only if the save counter is still what it was when it was asked (and the database checks
          that again at the instant of the swap): anything saved after the backup was taken is never replaced silently. */
  async function useTheirsNow(pick) {
    try { await DB.snapshot(); }
    catch (e) {
      console.error('saving before a sync replace failed', e);
      UI.toast('Nothing was replaced: this device could not save its own changes first. Try again in a moment.', 'error');
      return null;
    }
    const counter = DB.localRev();
    let backup = await takeSyncBackup();
    for (;;) {
      if (!backup) return null;
      const answer = await askSyncBackupKept(backup);
      if (answer === 'again') { backup = await takeSyncBackup(); continue; }
      if (answer !== 'replace') { UI.toast('Nothing was replaced. This device keeps its data, and the choice is still open.'); return null; }
      break;
    }
    if (!requireAdmin('choose which synced data to keep')) return null;
    if (DB.localRev() !== counter) {
      UI.toast('Nothing was replaced: this device’s data changed after the backup was taken. Look at both sides again and choose again.', 'error', 6000);
      return null;
    }
    return Sync.resolveConflict({ use: pick.id });
  }
  // The backup file before a sync replace: { filename, folder }, or null (the person is told) when it could not be made.
  async function takeSyncBackup() {
    try { return await performBackupDownload('pre-sync'); }
    catch (e) {
      console.error('pre-sync backup failed', e);
      UI.toast('The backup of this device’s data could not be saved, so nothing was changed: ' + (e && e.message ? e.message : String(e)), 'error');
      return null;
    }
  }
  /* The one dialog that can be answered while the page is blocked for a replace: it says where the backup file went and asks for a yes.
     A danger dialog (the red button is Cancel). Resolves to 'replace', 'again' or 'cancel' (Escape and a click beside it are Cancel). */
  function askSyncBackupKept(backup) {
    const file = `<strong>${esc(backup.filename)}</strong>`;
    const where = backup.folder
      ? `A backup file of this device’s data, ${file}, was saved to the backup folder <strong>${esc(backup.folder)}</strong>.`
      : `A backup file of this device’s data, ${file}, was sent to this browser’s downloads. The app cannot tell whether the browser saved it: check that the file is in your downloads folder before you go on.`;
    return new Promise((resolve) => {
      const m = UI.openModal(`
        <div class="head"><span class="modal-title">${ic('alert')} Before Replacing This Device’s Data</span></div>
        <div class="body"><div class="stack" id="sync-backup-check">
          <p class="mt-0 mb-0" id="sync-backup-where">${where}</p>
          <p class="mt-0 mb-0">Replacing this device’s data cannot be undone. The backup file is the only way back to it.</p>
        </div></div>
        <div class="foot">
          <button class="btn btn-danger" data-sync-answer="cancel">Cancel</button>
          <button class="btn btn-secondary" data-sync-answer="again">${ic('file')} Download Again</button>
          <button class="btn btn-secondary" data-sync-answer="replace">Replace This Device’s Data</button>
        </div>`, null, () => resolve('cancel'));
      const dim = m.closest('.modal-dim');
      dim.classList.add('sync-block-dim');
      dim.setAttribute('data-sync-block-dialog', '');
      m.querySelectorAll('[data-sync-answer]').forEach((b) => {
        b.onclick = () => { UI.closeDim(dim); resolve(b.dataset.syncAnswer); };
      });
    });
  }

  function afterSyncResolve(r, said) {
    if (r.ok) { UI.toast(said); refresh(); return; }
    UI.toast(r.message || 'That could not be done.', 'error');
    // The choices changed while the person decided: show them the new situation.
    if (['conflict-changed', 'not-offered', 'nothing-to-keep', 'cannot-use-theirs', 'changed-since-choice', 'not-now', 'cannot-save-now'].includes(r.code) && syncStatus().state === 'conflict') openSyncConflictDialog();
    else refresh();
  }

  // "Keep in List" on a one-off booking tag (owner's ruling B18): it becomes an ordinary term, which
  // every tag picker offers. Not a command (a Settings action), so Admin Mode is checked here too.
  function keepOneOffTag(tag) {
    if (!requireAdmin('keep a one-off tag in the list')) return;
    if (!DB.promoteOneOffTag(String(tag || ''))) { UI.toast('That tag is no longer a one-off tag', 'error'); refresh(); return; }
    UI.toast(`"${tag}" is now in the tag list`);
    refresh();
  }

  // Empties the Security Flags list. Not a command (it is a Settings action, like the other cards),
  // so Admin Mode is checked here as well as by the dispatcher.
  function clearSecurityFlags() {
    if (!requireAdmin('clear the security flags')) return;
    DB.run('DELETE FROM security_flags');
    UI.toast('Security flags cleared');
    refresh();
  }

  // A new pairing code: 24 characters from an alphabet without look-alikes (no 0 O 1 l I), drawn
  // from the browser's secure random source. Bytes that would favour some characters are thrown
  // away, so every character is equally likely. It only fills the box (and shows it, so it can be
  // copied); the person saves it, and pastes the same code into the extension's settings.
  const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  function makePairingCode(length = 24) {
    const limit = 256 - (256 % CODE_ALPHABET.length);
    let out = '';
    while (out.length < length) {
      const bytes = global.crypto.getRandomValues(new Uint8Array(length * 2));
      for (let i = 0; i < bytes.length && out.length < length; i++) {
        if (bytes[i] < limit) out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
      }
    }
    return out;
  }

  function generateAssistantCode() {
    if (!requireAdmin('make a new pairing code')) return;
    const input = document.getElementById('assistant-code');
    if (!input) return;
    if (!(global.crypto && global.crypto.getRandomValues)) {
      UI.toast('This browser cannot make a code here. Type one of at least 20 characters instead.', 'error');
      return;
    }
    input.value = makePairingCode();
    input.classList.remove('is-invalid');
    input.type = 'text';
    const toggle = document.getElementById('assistant-code-toggle');
    if (toggle) {
      toggle.setAttribute('aria-pressed', 'true');
      toggle.innerHTML = `${ic('x')} Hide`;
    }
    UI.toast('New code made. Copy it into the extension\u2019s settings, then save.');
  }

  function copyAssistantCode() {
    if (!requireAdmin('copy the pairing code')) return;
    const input = document.getElementById('assistant-code');
    if (!input) return;
    if (!input.value.trim()) { UI.toast('There is no code to copy yet. Generate one first.', 'error'); return; }
    return UI.copyToClipboard(input.value.trim(), 'Pairing code copied');
  }

  // The code is a secret: showing it needs Admin Mode (the same words as the control's hint); hiding it again never does.
  function toggleAssistantCodeVisible(el, force) {
    const input = document.getElementById('assistant-code');
    if (!input) return;
    const show = input.type === 'password';
    if (show && force !== true && !requireAdmin('show the pairing code')) return;
    input.type = show ? 'text' : 'password';
    el.setAttribute('aria-pressed', show ? 'true' : 'false');
    el.innerHTML = `${ic(show ? 'x' : 'eye')} ${show ? 'Hide' : 'Show'}`;
  }

  // Saves both the standing discount inputs AND the per-org pricing-tier <select>s the Settings
  // Group Discounts editor renders side by side (one button, one save, same as before this
  // feature) — a blank tier selection clears the org's assignment (DB.setGroupTier deletes the
  // row rather than storing a null, so it falls back to the legacy overhead sum, see db.js).
  function saveGroupDiscounts() {
    if (!requireAdmin('change group discounts and tiers')) return;
    const inputs = [...document.querySelectorAll('.group-discount-input')];
    // Validate every row BEFORE writing any of them — a partial save (some labs written, one
    // rejected midway) would be more confusing than refusing the whole thing up front.
    for (const inp of inputs) {
      if (rejectOutOfPercentRange(Number(inp.value) || 0, `${inp.dataset.org} discount %`)) return;
    }
    // Validated-all-or-nothing: every lab's discount AND tier assignment is one save from the
    // admin's point of view (one button), so a failure partway through must not leave some labs
    // written and others not.
    DB.transaction(() => {
      inputs.forEach((inp) => DB.setGroupDiscount(inp.dataset.org, Number(inp.value) || 0));
      document.querySelectorAll('.group-tier-select').forEach((sel) => {
        DB.setGroupTier(sel.dataset.org, sel.value ? Number(sel.value) : null);
      });
    });
    UI.toast('Group discounts & tiers saved');
    refresh();
  }

  // Category Billing (Settings): one row per DB.vocabList('BOOKING_CATEGORY') entry, each an
  // independent DB.setCategoryPolicy call — a facility-SETTINGS write, same "applies to NEW
  // bookings only" framing as the card's own copy; no existing meetings row is ever touched here.
  function saveCategoryPolicies() {
    if (!requireAdmin('change category billing')) return;
    const rowEls = [...document.querySelectorAll('.cat-policy-row')];
    // Validate every row BEFORE writing any of them, via the same rejectOutOfPercentRange helper
    // every other percent field in this file uses: DB.setCategoryPolicy clamps a negative to 0 as
    // a defensive floor (a belt-and-suspenders guard against some other future caller), but a
    // value the admin actually typed here — negative, or over 100% — is a mistake that should be
    // rejected with a toast naming the category, not silently clamped and saved without a word.
    // A whole-form validation (rather than skipping just the bad row) avoids half the categories
    // saving and one silently not, which the admin would have no way to notice.
    for (const rowEl of rowEls) {
      const category = rowEl.dataset.category;
      if (!category) continue;
      const pctEl = rowEl.querySelector('.cat-staff-pct');
      if (!pctEl) continue;
      if (rejectOutOfPercentRange(pctEl.value, `"${category}" staff %`)) return;
    }
    // Validated-all-or-nothing: every category's policy is written by one button, so a failure
    // partway through must not leave some categories saved and others still holding their old
    // policy — the whole-form validation above already promises "all or nothing" to the admin.
    DB.transaction(() => {
      rowEls.forEach((rowEl) => {
        const category = rowEl.dataset.category;
        if (!category) return;
        const pctEl = rowEl.querySelector('.cat-staff-pct');
        const reqEl = rowEl.querySelector('.cat-requires-staff');
        const followEl = rowEl.querySelector('.cat-follow-assisted');
        DB.setCategoryPolicy(category, {
          staff_pct: pctEl ? Number(pctEl.value) || 0 : 100,
          requires_staff: !!(reqEl && reqEl.checked),
          follow_assisted: !!(followEl && followEl.checked)
        });
      });
    });
    UI.toast('Category billing policies saved');
    refresh();
  }

  // Keeps the training row honest while "Same as assisted session" is checked: the disabled %
  // input still shows training's own STORED value, but the percent actually billed comes from the
  // assisted-session row — so a visible hint mirrors that effective percent live (updated from
  // both the checkbox and the assisted row's % input) without ever changing the stored value.
  function syncCategoryBillingHints() {
    const rows = [...document.querySelectorAll('.cat-policy-row')];
    const assistedRow = rows.find((r) => r.dataset.category === 'assisted session');
    const trainingRow = rows.find((r) => r.dataset.category === 'training');
    if (!trainingRow) return;
    const followEl = trainingRow.querySelector('.cat-follow-assisted');
    const pctEl = trainingRow.querySelector('.cat-staff-pct');
    const hintEl = trainingRow.querySelector('.cat-follow-hint');
    const on = !!(followEl && followEl.checked);
    if (pctEl) pctEl.disabled = on;
    if (hintEl) {
      hintEl.hidden = !on;
      if (on) {
        const assistedPct = assistedRow ? Number((assistedRow.querySelector('.cat-staff-pct') || {}).value) || 0 : 100;
        hintEl.textContent = `→ billing at assisted session's ${assistedPct}% (the disabled value above is ignored)`;
      }
    }
  }

  // Renames a booking category everywhere it appears (meetings.category, its category_policies
  // row, and the BOOKING_CATEGORY vocab) via DB.renameBookingCategory — see that function's
  // comments in db.js for the merge-vs-plain-rename distinction. consult/training/assisted
  // session are protected (Views.settings() omits the button for them entirely), so this is
  // never called for one, but DB.renameBookingCategory also refuses them defensively.
  function renameCategoryFromSettings(cat) {
    const bookings = DB.countBookingCategoryRefs(cat);
    UI.openModal(`
      <div class="head"><span class="modal-title">${ic('edit')} Rename Category</span></div>
      <div class="body"><div class="stack">
        <p class="mt-0 mb-8">This renames the category on every booking that uses it (${bookings} booking${bookings === 1 ? '' : 's'}).</p>
        <div class="field"><label>New Name *</label><input class="input" id="cat-rename-to" value="${esc(cat)}" /></div>
      </div></div>
      <div class="foot">
        <button class="btn btn-secondary" data-act="close">Cancel</button>
        <button class="btn btn-primary" id="cat-rename-go">${ic('check')} Rename Category</button>
      </div>`, (modalEl) => {
      modalEl.querySelector('#cat-rename-go').onclick = () => {
        if (!requireAdmin('rename a booking category')) return;
        const newName = modalEl.querySelector('#cat-rename-to').value.trim();
        if (!newName) { UI.toast('Enter a new name', 'error'); return; }
        if (newName === cat) { UI.toast('That’s already the current name', 'error'); return; }
        const result = DB.renameBookingCategory(cat, newName);
        if (!result) { UI.toast('Rename failed', 'error'); return; }
        UI.toast(result.merged
          ? `Category merged into "${newName}" on ${result.bookings} booking${result.bookings === 1 ? '' : 's'}`
          : `Category renamed on ${result.bookings} booking${result.bookings === 1 ? '' : 's'}`);
        UI.closeDim(modalEl.closest('.modal-dim'));
        refresh();
      };
    });
  }

  // Removes a booking category from the category list — only offered once no booking uses it
  // (DB.countBookingCategoryRefs === 0); otherwise the admin is pointed at rename instead, since
  // a category still in use can't just vanish out from under its bookings.
  async function removeCategoryFromSettings(cat) {
    if (!requireAdmin('remove a booking category')) return;
    const refs = DB.countBookingCategoryRefs(cat);
    if (refs > 0) {
      UI.toast(`This category is still used by ${refs} booking${refs === 1 ? '' : 's'} — rename it instead.`, 'error');
      return;
    }
    const ok = await UI.confirmModal('Remove Category', `Remove "${esc(cat)}" from the category list?`, { danger: true, confirmText: 'Remove' });
    if (!ok) return;
    DB.removeBookingCategory(cat);
    UI.toast(`Category "${cat}" removed`);
    refresh();
  }

  // Rename/merge a lab name everywhere it appears (people.organization, meetings.group_org, and
  // its group_discounts row) — a red-Cancel confirm names exactly what will change before it
  // touches anything, since the target name is free-text and could collide with an existing lab
  // (a merge, not a plain rename).
  function confirmRenameOrg(oldName, newName, refs, targetExists) {
    return new Promise((resolve) => {
      const parts = [];
      parts.push(`<strong>${refs.peopleCount}</strong> ${refs.peopleCount === 1 ? 'person' : 'people'}`);
      parts.push(`<strong>${refs.bookingsCount}</strong> booking${refs.bookingsCount === 1 ? '' : 's'}' saved group label`);
      if (refs.hasDiscount) {
        parts.push(targetExists
          ? `its discount row will be dropped — <strong>${esc(newName)}</strong> already has its own standing discount, which is kept`
          : `its standing discount row moves to <strong>${esc(newName)}</strong>`);
      }
      if (refs.hasTier) {
        parts.push(targetExists
          ? `its pricing tier assignment will be dropped — <strong>${esc(newName)}</strong> already has its own tier, which is kept`
          : `its pricing tier assignment moves to <strong>${esc(newName)}</strong>`);
      }
      const m = UI.openModal(`
        <div class="head"><span class="t" style="font-weight:600">${targetExists ? 'Merge' : 'Rename'} Lab / Group?</span></div>
        <div class="body">
          <p class="mt-0 mb-8">${targetExists
            ? `<strong>${esc(newName)}</strong> already exists — every reference to <strong>${esc(oldName)}</strong> will be merged into it. This changes:`
            : `Rename <strong>${esc(oldName)}</strong> to <strong>${esc(newName)}</strong> everywhere. This changes:`}</p>
          <ul class="mt-0 mb-8">${parts.map((p) => `<li>${p}</li>`).join('')}</ul>
          <p class="faint small mt-0 mb-0">Group discount percentages already saved on past bookings are historical billing records and are not recalculated.</p>
        </div>
        <div class="foot">
          <button class="btn btn-danger" data-act="cancel">Cancel</button>
          <button class="btn btn-secondary" data-act="rename">${targetExists ? 'Merge' : 'Rename'}</button>
        </div>`, null, () => resolve(false));
      const dim = m.closest('.modal-dim');
      m.querySelector('[data-act="cancel"]').onclick = () => { UI.closeDim(dim); resolve(false); };
      m.querySelector('[data-act="rename"]').onclick = () => { UI.closeDim(dim); resolve(true); };
    });
  }

  async function renameOrgFromSettings() {
    if (!requireAdmin('rename or merge a lab')) return;
    const fromEl = document.getElementById('rename-org-from');
    const toEl = document.getElementById('rename-org-to');
    if (!fromEl || !toEl) return;
    const oldName = fromEl.value;
    const newName = toEl.value.trim();
    if (!newName) { UI.toast('Enter a new name', 'error'); return; }
    if (newName === oldName) { UI.toast('That’s already the current name', 'error'); return; }

    const refs = DB.countOrgRefs(oldName);
    const targetExists = DB.listAllOrgNames().some((o) => o === newName);
    const ok = await confirmRenameOrg(oldName, newName, refs, targetExists);
    if (!ok) return;

    const result = DB.renameOrganization(oldName, newName);
    if (!result) { UI.toast('Rename failed', 'error'); return; }
    const bits = [`${result.peopleCount} ${result.peopleCount === 1 ? 'person' : 'people'}`, `${result.bookingsCount} booking${result.bookingsCount === 1 ? '' : 's'}`];
    if (result.merged) bits.push('discount merged');
    else if (result.discountMoved) bits.push('discount moved');
    if (result.tierMerged) bits.push('tier merged');
    else if (result.tierMoved) bits.push('tier moved');
    UI.toast(`Renamed ${oldName} → ${newName}: ${bits.join(', ')}`);
    refresh();
  }

  /* ---------------- Grants CRUD (Settings) ----------------
     A grant is a name/number pair with an allowed-users join table (grant_users), pickable on
     bookings and projects for billing reconciliation. Like people/instruments it is retired, not
     deleted, once anything references it — see retireGrant below and DB.countGrantRefs. There is
     deliberately no denormalized grant-name column anywhere (the Settings name/number display
     toggle would make a frozen string wrong by design) — every display goes through DB.grantLabel,
     the one place that resolves a grant to text, so app.js/views.js/exports.js can never disagree. */

  // Allowed-users picker items: selectable = not retired (grants don't have an is_staff-style
  // restriction — any active person can be an allowed user of a grant). `assignedIds` (the ids
  // already in grant_users when editing) are unioned in so a since-retired allowed user still
  // renders their badge and survives the next save, per CLAUDE.md's picker rule.
  function grantUserItems(assignedIds) {
    const extraIds = [...new Set((assignedIds || []).map(Number).filter((n) => Number.isFinite(n)))];
    const extraClause = extraIds.length ? ` OR id IN (${extraIds.map(() => '?').join(',')})` : '';
    const rows = DB.rows(
      `SELECT id, name, type, organization, department, is_retired FROM people WHERE is_retired=0${extraClause} ORDER BY name`,
      extraIds
    );
    return rows.map((r) => ({
      id: r.id,
      retired: !!r.is_retired,
      name: UI.retiredName(r.name, r.is_retired),
      meta: [r.organization, r.department].filter(Boolean).join(' · ') || r.type || '',
      tip: r.type || 'Person'
    }));
  }

  // Grant <select> options for the plain (non-token) picker on bookings/projects: selectable =
  // not retired OR already the value on the record being edited (`currentId`) — same rule as
  // everywhere else, applied to a <select> instead of a token picker since a booking/project has
  // at most one grant.
  function grantSelectOptions(currentId) {
    return DB.rows('SELECT id, name, number, is_retired FROM grants WHERE is_retired=0 OR id=? ORDER BY is_retired, name', [currentId || 0]);
  }
  // `keepMissing` (Edit Project): a record can hold a grant id whose grant no longer exists
  // (projects.grant_id has no link to the grants table). Without an option for it the select
  // would show "No Grant" and an unrelated save would clear the id, so it stays selected, labelled
  // as missing so the person can see what it is.
  function grantSelectField(id, selected, { keepMissing = false } = {}) {
    const opts = grantSelectOptions(selected);
    const missing = keepMissing && selected != null && selected !== '' && !opts.some((g) => g.id === selected);
    return `<div class="field">
      <label>Grant</label>
      <select class="input" id="${id}">
        <option value="">-- No Grant --</option>
        ${missing ? `<option value="${esc(selected)}" selected>Grant no longer on record</option>` : ''}
        ${opts.map((g) => `<option value="${g.id}" ${g.id === selected ? 'selected' : ''}>${esc(UI.retiredName(DB.grantLabel(g), g.is_retired))}</option>`).join('')}
      </select>
    </div>`;
  }

  function addGrant() {
    UI.openModal(`
      <div class="head"><span class="modal-title">${ic('tag')} Add Grant</span></div>
      <div class="body"><div class="stack">
        <div class="field"><label>Grant Name *</label><input class="input" id="g-name" placeholder="e.g. CAR-T Immunology R01" /></div>
        <div class="field"><label>Grant Number</label><input class="input" id="g-number" placeholder="e.g. NIH R01-AI154920" /></div>
        <div class="field"><label>Note</label><input class="input" id="g-note" placeholder="Optional note" /></div>
        ${tokenPickerField('grant-users', 'Allowed Users', '+ Add person…')}
      </div></div>
      <div class="foot">
        <button class="btn btn-secondary" data-act="close">Cancel</button>
        <button class="btn btn-primary" data-act="g-save">Save Grant</button>
      </div>`, (m) => {
      mountTokenPicker(m, 'grant-users', grantUserItems());
    });
  }

  // Reads the open Add/Edit Grant dialog into the shape grants.create / grants.update take.
  // `prefix` is 'g' for the add dialog and 'ge' for the edit one. The Allowed Users list is sent
  // whole, as the picker shows it.
  function readGrantForm(m, prefix) {
    const val = (id) => m.querySelector(`#${prefix}-${id}`).value;
    return { name: val('name'), number: val('number'), note: val('note'), userIds: readTokenIds(m, 'grant-users') };
  }

  async function gSave() {
    const m = UI.topModal();
    const res = await runCommand('grants.create', readGrantForm(m, 'g'));
    if (!res) return;
    UI.closeDim(m.closest('.modal-dim'));
    UI.toast(res.message);
    refresh();
  }

  function editGrant(id) {
    const g = DB.row('SELECT * FROM grants WHERE id=?', [id]);
    if (!g) return;
    const currentUsers = DB.rows('SELECT person_id FROM grant_users WHERE grant_id=?', [id]).map((r) => r.person_id);

    UI.openModal(`
      <div class="head"><span class="modal-title">${ic('edit')} Edit Grant</span></div>
      <div class="body"><div class="stack">
        <div class="field"><label>Grant Name *</label><input class="input" id="ge-name" value="${esc(g.name)}" /></div>
        <div class="field"><label>Grant Number</label><input class="input" id="ge-number" value="${esc(g.number || '')}" /></div>
        <div class="field"><label>Note</label><input class="input" id="ge-note" value="${esc(g.note || '')}" /></div>
        ${tokenPickerField('grant-users', 'Allowed Users', '+ Add person…')}
      </div></div>
      <div class="foot">
        <button class="btn btn-secondary" data-act="close">Cancel</button>
        <button class="btn btn-primary" data-act="g-edit-save" data-id="${g.id}">Save Changes</button>
      </div>`, (m) => {
      mountTokenPicker(m, 'grant-users', grantUserItems(currentUsers));
      m.querySelector('.token-picker[data-kind="grant-users"]')._setSelected(currentUsers);
    });
  }

  async function gEditSave(id) {
    const m = UI.topModal();
    const res = await runCommand('grants.update', Object.assign({ id: Number(id) }, readGrantForm(m, 'ge')));
    if (!res) return;
    UI.closeDim(m.closest('.modal-dim'));
    UI.toast(res.message);
    refresh();
  }

  /* Same reasoning as retirePerson/retireInstrument above: a grant that billed real projects or
     bookings must stay on those records for reconciliation, so it is retired rather than deleted
     once anything references it; a grant nothing refers to is deleted. Which of the two happens,
     and the clean-up a delete does, is decided in grants.retire (js/commands-grants.js), which
     also words the confirmation. */
  async function retireGrant(id) {
    const res = await runCommand('grants.retire', { id: Number(id) });
    if (!res) return;
    UI.toast(res.message);
    refresh();
  }

  async function restoreGrant(id) {
    const res = await runCommand('grants.restore', { id: Number(id) });
    if (!res) return;
    UI.toast(res.message);
    refresh();
  }

  /* ---------------- Service Entries CRUD (roadmap 2.3) ----------------
     A standalone billable line item outside any booking — technician time, sample prep, per-unit
     items. Same Project Costs counting rule as a booking's cost snapshot (is_cancelled &&
     !billing_retained ⇒ 0), but no denormalized display columns: every render resolves staff/
     instrument/grant fresh via a join, same as a booking's grant_id. total_cost is a SNAPSHOT
     (qty*rate at save time) computed here and in seedSampleData ONLY — never recomputed by
     reports/exports, matching every other cost snapshot in this app. */

  // Performing-staff <select> options: selectable = Facility Staff AND not retired, OR already
  // the value on the entry being edited (`currentId`) — same "selectable = not retired OR already
  // selected" rule as bkStaffItems, applied to a plain <select> since an entry has at most one
  // performing staff member. data-rate on each option feeds the live rate prefill on selection.
  function serviceStaffSelectOptions(currentId) {
    return DB.rows(
      `SELECT id, name, rate, is_retired, is_staff FROM people
       WHERE (is_staff=1 AND is_retired=0) OR id=? ORDER BY is_retired, name`,
      [currentId || 0]
    );
  }
  function serviceStaffSelectField(id, selected) {
    const opts = serviceStaffSelectOptions(selected);
    return `<div class="field">
      <label>Performing Staff</label>
      <select class="input" id="${id}">
        <option value="">-- None --</option>
        ${opts.map((p) => `<option value="${p.id}" data-rate="${esc(p.rate || 0)}" ${p.id === selected ? 'selected' : ''}>${esc(UI.retiredName(p.name, p.is_retired))}${!p.is_staff && !p.is_retired ? ' (no longer Facility Staff)' : ''}</option>`).join('')}
      </select>
    </div>`;
  }

  // Same "not retired OR already selected" rule, applied to the optional Instrument <select>.
  function serviceInstrumentSelectOptions(currentId) {
    return DB.rows('SELECT id, name, is_retired FROM instruments WHERE is_retired=0 OR id=? ORDER BY is_retired, name', [currentId || 0]);
  }
  function serviceInstrumentSelectField(id, selected) {
    const opts = serviceInstrumentSelectOptions(selected);
    return `<div class="field">
      <label>Instrument (optional)</label>
      <select class="input" id="${id}">
        <option value="">-- No Instrument --</option>
        ${opts.map((i) => `<option value="${i.id}" ${i.id === selected ? 'selected' : ''}>${esc(UI.retiredName(i.name, i.is_retired))}</option>`).join('')}
      </select>
    </div>`;
  }

  function serviceEntryProjectOptions(selectedId) {
    return DB.rows('SELECT id, title FROM projects ORDER BY title').map((p) =>
      `<option value="${p.id}" ${selectedId === p.id ? 'selected' : ''}>${esc(p.title)}</option>`).join('');
  }

  // Live total = qty * rate, and the Performing Staff select prefills Rate from that person's own
  // rate whenever a different staff member is picked (people.rate — the simple, documented choice;
  // see task notes for why a tier-resolved rate was not wired in here).
  function recomputeServiceEntryTotal(m, prefix) {
    const qty = Number((m.querySelector('#' + prefix + '-qty') || {}).value) || 0;
    const rate = Number((m.querySelector('#' + prefix + '-rate') || {}).value) || 0;
    const total = UI.round2(qty * rate);
    const el = m.querySelector('#' + prefix + '-total');
    if (el) el.textContent = fmtMoney(total);
    return total;
  }
  function mountServiceEntryModal(m, prefix) {
    const staffEl = m.querySelector('#' + prefix + '-staff');
    const rateEl = m.querySelector('#' + prefix + '-rate');
    const qtyEl = m.querySelector('#' + prefix + '-qty');
    if (staffEl) staffEl.addEventListener('change', () => {
      // A cancelled entry's rate is locked (serviceEntries.update refuses a change), so picking
      // another staff member must not repaint it.
      if (rateEl && !rateEl.disabled) {
        const opt = staffEl.options[staffEl.selectedIndex];
        rateEl.value = opt ? (opt.dataset.rate || 0) : 0;
        recomputeServiceEntryTotal(m, prefix);
      }
    });
    if (rateEl) rateEl.addEventListener('input', () => recomputeServiceEntryTotal(m, prefix));
    if (qtyEl) qtyEl.addEventListener('input', () => recomputeServiceEntryTotal(m, prefix));
    // The new dialog opens at quantity x rate. The edit dialog opens showing the STORED total —
    // a legacy row can disagree with quantity x rate, and the command keeps it until one of them
    // actually changes — and switches to the live figure only once the person edits one.
    if (prefix === 'se') recomputeServiceEntryTotal(m, prefix);
  }

  // `projectId` prefills the project select — passed by the Project Costs card's own "+ Service
  // Entry" button (data-project-id); the Reports screen's button omits it, so ctx.project (null
  // there) leaves the entry facility-wide.
  function newServiceEntry(projectId) {
    const pid = projectId != null && projectId !== '' ? Number(projectId) : null;
    UI.openModal(`
      <div class="head"><span class="modal-title">${ic('tag')} New Service Entry</span></div>
      <div class="body"><div class="stack">
        <div class="field"><label>Description *</label><input class="input" id="se-desc" placeholder="e.g. Retroactive image analysis support" /></div>
        <div class="grid cols-2">
          <div class="field"><label>Date</label><input type="date" class="input" id="se-date" value="${esc(UI.today())}" /></div>
          ${serviceStaffSelectField('se-staff', null)}
        </div>
        <div class="grid cols-3">
          <div class="field">
            <label>Project (optional)</label>
            <select class="input" id="se-project">
              <option value="">-- Facility-wide / No Project --</option>
              ${serviceEntryProjectOptions(pid)}
            </select>
          </div>
          ${grantSelectField('se-grant', null)}
          ${serviceInstrumentSelectField('se-inst', null)}
        </div>
        <div class="grid cols-3">
          <div class="field"><label>Quantity</label><input type="number" min="0" step="any" class="input" id="se-qty" value="1" /></div>
          ${vocabField({ category: 'SERVICE_UNIT', id: 'se-unit', label: 'Unit', selected: 'hour', placeholder: '-- Select Unit --' })}
          <div class="field"><label>Rate</label><input type="number" min="0" step="any" class="input" id="se-rate" value="0" /></div>
        </div>
        <div class="field"><label>Total</label><div class="mono font-medium" id="se-total">${fmtMoney(0)}</div></div>
      </div></div>
      <div class="foot">
        <button class="btn btn-secondary" data-act="close">Cancel</button>
        <button class="btn btn-primary" data-act="se-save">Save Entry</button>
      </div>`, (m) => mountServiceEntryModal(m, 'se'));
  }

  // Reads the open New/Edit Service Entry dialog into the shape serviceEntries.create / .update
  // take. `prefix` is 'se' for the new dialog and 'see' for the edit one. An empty select is null,
  // never ''. A locked input (quantity and rate on a cancelled entry) is not sent: the person
  // cannot change it, so the command is not asked to.
  function readServiceEntryForm(m, prefix) {
    const el = (id) => m.querySelector(`#${prefix}-${id}`);
    const val = (id) => (el(id) ? el(id).value : '');
    const idOrNull = (id) => (val(id) ? Number(val(id)) : null);
    const input = {
      description: val('desc'), staffId: idOrNull('staff'), projectId: idOrNull('project'),
      grantId: idOrNull('grant'), instrumentId: idOrNull('inst'), unit: val('unit')
    };
    // serviceEntries.update turns a blank date into today, so a blank stored date left blank, and a
    // stored value the box could not show, are both left unsent: the entry keeps what it had.
    putDate(input, 'date', el('date'), true);
    if (el('qty') && !el('qty').disabled) input.qty = Number(val('qty')) || 0;
    if (el('rate') && !el('rate').disabled) input.rate = Number(val('rate')) || 0;
    return input;
  }

  async function seSave() {
    const m = UI.topModal();
    const res = await runCommand('serviceEntries.create', readServiceEntryForm(m, 'se'));
    if (!res) return;
    UI.closeDim(m.closest('.modal-dim'));
    UI.toast(res.message);
    refresh();
  }

  function editServiceEntry(id) {
    const e = DB.row('SELECT * FROM service_entries WHERE id=?', [id]);
    if (!e) return;
    UI.openModal(`
      <div class="head"><span class="modal-title">${ic('edit')} Edit Service Entry</span></div>
      <div class="body"><div class="stack">
        <div class="field"><label>Description *</label><input class="input" id="see-desc" value="${esc(e.description)}" /></div>
        <div class="grid cols-2">
          <div class="field"><label>Date</label><input type="date" class="input" id="see-date" value="${esc(e.date || '')}"${dateStored(e.date)} /></div>
          ${serviceStaffSelectField('see-staff', e.person_id)}
        </div>
        <div class="grid cols-3">
          <div class="field">
            <label>Project (optional)</label>
            <select class="input" id="see-project">
              <option value="">-- Facility-wide / No Project --</option>
              ${serviceEntryProjectOptions(e.project_id)}
            </select>
          </div>
          ${grantSelectField('see-grant', e.grant_id)}
          ${serviceInstrumentSelectField('see-inst', e.instrument_id)}
        </div>
        <div class="grid cols-3">
          <div class="field"><label>Quantity</label><input type="number" min="0" step="any" class="input" id="see-qty" value="${esc(e.qty || 0)}" ${e.is_cancelled ? 'disabled' : ''} /></div>
          ${vocabField({ category: 'SERVICE_UNIT', id: 'see-unit', label: 'Unit', selected: e.unit || '', placeholder: '-- Select Unit --' })}
          <div class="field"><label>Rate</label><input type="number" min="0" step="any" class="input" id="see-rate" value="${esc(e.rate || 0)}" ${e.is_cancelled ? 'disabled' : ''} /></div>
        </div>
        ${e.is_cancelled ? '<div class="hint" id="see-locked-hint">Quantity and rate are locked while this entry is cancelled. Reinstate it to change them.</div>' : ''}
        <div class="field"><label>Total</label><div class="mono font-medium" id="see-total">${fmtMoney(e.total_cost || 0)}</div></div>
      </div></div>
      <div class="foot">
        ${e.is_cancelled
          ? `<button class="btn btn-secondary" data-act="se-reinstate" data-id="${e.id}" style="margin-right:auto">${ic('rocket')} Reinstate</button>`
          : `<button class="btn btn-secondary" data-act="se-cancel" data-id="${e.id}" style="margin-right:auto">${ic('archive')} Cancel Entry</button>`}
        <button class="btn btn-secondary" data-act="close">Cancel</button>
        <button class="btn btn-primary" data-act="se-edit-save" data-id="${e.id}">Save Changes</button>
      </div>`, (m) => mountServiceEntryModal(m, 'see'));
  }

  async function seEditSave(id) {
    const m = UI.topModal();
    const res = await runCommand('serviceEntries.update', Object.assign({ id: Number(id) }, readServiceEntryForm(m, 'see')));
    if (!res) return;
    UI.closeDim(m.closest('.modal-dim'));
    UI.toast(res.message);
    refresh();
  }

  // Answers serviceEntries.cancel's `choice` (Admin Mode, an entry with a charge): the abort
  // ("Keep Entry") is the safe way out, so it carries the danger colour, as on every dialog here.
  // Resolves to 'keep', 'waive', or null when the person backs out. The wording comes from the
  // command; this only lays it out.
  function chooseServiceEntryCancelBilling(choice) {
    const label = (value) => esc((choice.options.find((o) => o.value === value) || {}).label || value);
    return new Promise((resolve) => {
      const m = UI.openModal(`
        <div class="head"><span class="t" style="font-weight:600">${esc(choice.title)}</span></div>
        <div class="body"><p class="mt-0 mb-8">${esc(choice.message)}</p></div>
        <div class="foot">
          <button class="btn btn-danger" data-act="abort">Keep Entry</button>
          <button class="btn btn-secondary" data-act="waive">${label('waive')}</button>
          <button class="btn btn-secondary" data-act="keep">${label('keep')}</button>
        </div>`, null, () => resolve(null));
      const dim = m.closest('.modal-dim');
      m.querySelector('[data-act="abort"]').onclick = () => { UI.closeDim(dim); resolve(null); };
      m.querySelector('[data-act="waive"]').onclick = () => { UI.closeDim(dim); resolve('waive'); };
      m.querySelector('[data-act="keep"]').onclick = () => { UI.closeDim(dim); resolve('keep'); };
    });
  }

  /* Cancelling, not deleting — same reasoning as cancelBooking: the entry stays on the record
     either way. Whether a charge is kept or waived, and who may waive it, is decided in
     serviceEntries.cancel (js/commands-grants.js). Callable both from a list row (Project Costs /
     Reports — no modal open) and from inside the edit modal's footer, so it closes whatever modal
     is open after acting, if any. */
  async function cancelServiceEntry(id) {
    const res = await runCommand('serviceEntries.cancel', { id: Number(id) }, { choose: chooseServiceEntryCancelBilling });
    if (!res) return;
    UI.toast(res.message);
    // Modals stack by appending dims, so the entry's own modal is the LAST one — closing the
    // first could take down a parent modal underneath it.
    const dims = document.querySelectorAll('.modal-dim');
    if (dims.length) UI.closeDim(dims[dims.length - 1]);
    refresh();
  }

  async function reinstateServiceEntry(id) {
    const res = await runCommand('serviceEntries.reinstate', { id: Number(id) });
    if (!res) return;
    UI.toast(res.message);
    // Topmost dim, as in cancelServiceEntry above.
    const dims = document.querySelectorAll('.modal-dim');
    if (dims.length) UI.closeDim(dims[dims.length - 1]);
    refresh();
  }

  /* ---------------- Custom Report Generator (ROADMAP 3.6) ----------------
     Entity + column definitions live in js/reports.js (Reports.getCustomReportEntities/Columns/
     computeCustomRows) — this section only builds the modal UI around them and never invents a
     field name of its own, so the preview table here and Exports.exportCustomXlsx can never
     disagree about what a column means.

     Persistence: only the last-used ENTITY + selected COLUMNS are remembered (UI.storage), per
     this item's first rejection finding. The date range is NEVER persisted — every time this
     modal opens it prefills from the Reports screen's OWN current Reports.getRange(), so the
     custom report always starts scoped to whatever the user is already looking at. */
  const CUSTOM_REPORT_PREFS_KEY = 'crm-custom-report-prefs';
  function loadCustomReportPrefs() {
    try {
      const raw = UI.storage.getItem(CUSTOM_REPORT_PREFS_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed.entity !== 'string' || !Array.isArray(parsed.columns)) return null;
      return parsed;
    } catch (_) { return null; } // corrupt/foreign localStorage value — fall back to defaults
  }
  function saveCustomReportPrefs(entity, columns) {
    try { UI.storage.setItem(CUSTOM_REPORT_PREFS_KEY, JSON.stringify({ entity, columns })); } catch (_) { /* storage unavailable/full — not fatal, just won't persist */ }
  }

  function customReportColumnsHtml(entityKey, checkedKeys) {
    const cols = Reports.getCustomReportColumns(entityKey);
    const checked = new Set(checkedKeys && checkedKeys.length ? checkedKeys : cols.map((c) => c.key));
    return cols.map((c) => {
      const isChecked = c.required || checked.has(c.key);
      return `<label class="row" style="gap:8px;align-items:center;cursor:${c.required ? 'default' : 'pointer'}">
        <input type="checkbox" class="custom-rep-col" value="${esc(c.key)}" ${isChecked ? 'checked' : ''} ${c.required ? 'disabled' : ''} />
        <span class="small">${esc(c.label)}${c.required ? ' <span class="faint">(required)</span>' : ''}</span>
      </label>`;
    }).join('');
  }

  function customReportPreviewHtml(spec, from, to) {
    const result = Reports.computeCustomRows(spec, from, to);
    if (!result.columns.length) return `<div class="faint small">Select at least one column.</div>`;
    const shown = result.rows.slice(0, 50);
    const notesHtml = result.notes.length
      ? `<div class="faint small mt-8">${result.notes.map((n) => esc(n)).join('<br/>')}</div>` : '';
    return `
      <div class="tbl-wrap" style="max-height:360px">
        <table class="tbl">
          <thead><tr>${result.columns.map((c) => `<th>${esc(c.label)}</th>`).join('')}</tr></thead>
          <tbody>
            ${!shown.length ? `<tr><td colspan="${result.columns.length}" class="faint small">No rows in this range.</td></tr>` : shown.map((r) => `
              <tr>${result.columns.map((c) => `<td class="small">${Reports.formatCustomCellDisplay(c, r[c.key])}</td>`).join('')}</tr>`).join('')}
          </tbody>
        </table>
      </div>
      ${result.rows.length > shown.length ? `<div class="faint small mt-8">Showing the first ${shown.length} of ${result.rows.length} rows; the export includes all of them.</div>` : ''}
      ${notesHtml}`;
  }

  function currentCustomReportSpec(m) {
    const entity = m.querySelector('input[name="custom-rep-entity"]:checked').value;
    const columns = Array.from(m.querySelectorAll('.custom-rep-col')).filter((el) => el.checked).map((el) => el.value);
    return { entity, columns };
  }

  function repCustom() {
    const prefs = loadCustomReportPrefs();
    const entities = Reports.getCustomReportEntities();
    const defaultEntity = (prefs && entities.some((e) => e.key === prefs.entity)) ? prefs.entity : entities[0].key;
    // ALWAYS mirrors the screen's current range on open — never a persisted/stale range (this
    // item's first rejection finding).
    const range = Reports.getRange();

    UI.openModal(`
      <div class="head"><span class="modal-title">${ic('filter')} Custom Report</span></div>
      <div class="body"><div class="stack">
        <div class="field">
          <label>Entity</label>
          <div class="stack" id="custom-rep-entities" style="gap:4px">
            ${entities.map((e) => `<label class="row" style="gap:8px;align-items:center;cursor:pointer">
              <input type="radio" name="custom-rep-entity" value="${esc(e.key)}" ${e.key === defaultEntity ? 'checked' : ''} />
              <span class="small">${esc(e.label)}</span>
            </label>`).join('')}
          </div>
        </div>
        <div class="grid cols-2">
          <div class="field"><label>From</label><input type="date" class="input" id="custom-rep-from" value="${esc(range.from)}" /></div>
          <div class="field"><label>To</label><input type="date" class="input" id="custom-rep-to" value="${esc(range.to)}" /></div>
        </div>
        <div class="field">
          <label>Columns</label>
          <div class="stack" id="custom-rep-columns" style="gap:4px">${customReportColumnsHtml(defaultEntity, prefs && prefs.entity === defaultEntity ? prefs.columns : null)}</div>
        </div>
        <div class="field">
          <label>Preview</label>
          <div id="custom-rep-preview"></div>
        </div>
      </div></div>
      <div class="foot">
        <button class="btn btn-secondary" data-act="close">Close</button>
        <button class="btn btn-secondary" data-act="rep-custom-run">${ic('eye')} Preview</button>
        <button class="btn btn-primary" data-act="rep-custom-export">${ic('file')} Export XLSX</button>
      </div>`, (m) => {
      const rerender = () => {
        const spec = currentCustomReportSpec(m);
        const from = m.querySelector('#custom-rep-from').value || '';
        const to = m.querySelector('#custom-rep-to').value || '';
        m.querySelector('#custom-rep-preview').innerHTML = customReportPreviewHtml(spec, from, to);
      };
      m.querySelectorAll('input[name="custom-rep-entity"]').forEach((r) => r.addEventListener('change', () => {
        const entityKey = m.querySelector('input[name="custom-rep-entity"]:checked').value;
        m.querySelector('#custom-rep-columns').innerHTML = customReportColumnsHtml(entityKey, null);
        m.querySelectorAll('.custom-rep-col').forEach((cb) => cb.addEventListener('change', rerender));
        rerender();
      }));
      m.querySelectorAll('.custom-rep-col').forEach((cb) => cb.addEventListener('change', rerender));
      m.querySelector('#custom-rep-from').addEventListener('change', rerender);
      m.querySelector('#custom-rep-to').addEventListener('change', rerender);
      rerender();
    });
  }

  function repCustomRun() {
    const m = UI.topModal();
    if (!m) return;
    const spec = currentCustomReportSpec(m);
    saveCustomReportPrefs(spec.entity, spec.columns);
    const from = m.querySelector('#custom-rep-from').value || '';
    const to = m.querySelector('#custom-rep-to').value || '';
    m.querySelector('#custom-rep-preview').innerHTML = customReportPreviewHtml(spec, from, to);
  }

  function repCustomExport() {
    const m = UI.topModal();
    if (!m) return;
    const spec = currentCustomReportSpec(m);
    saveCustomReportPrefs(spec.entity, spec.columns);
    const from = m.querySelector('#custom-rep-from').value || '';
    const to = m.querySelector('#custom-rep-to').value || '';
    Exports.exportCustomXlsx(Object.assign({}, spec, { from, to }));
  }

  function saveGrantDisplay() {
    if (!requireAdmin('change how grants are displayed')) return;
    const el = document.getElementById('cfg-grant-display');
    if (!el) return;
    DB.setConfig('grant_display', el.value === 'number' ? 'number' : 'name');
    UI.toast('Grant display setting saved');
    refresh();
  }

  /* ---------------- Pricing Tiers CRUD (Settings) ----------------
     A pricing tier is a named overhead percent (roadmap 2.2), replacing the old flat Internal/
     External pair — a group/lab is assigned at most one (see the Group Discounts editor's tier
     <select>, and saveGroupDiscounts above), and an instrument's rate can be overridden per tier
     (see instrumentTierRatesHtml above). Like grants/people/instruments it is retired, not deleted,
     once anything references it — see retirePricingTier below and DB.countTierRefs. */
  function addPricingTier() {
    UI.openModal(`
      <div class="head"><span class="modal-title">${ic('tag')} Add Pricing Tier</span></div>
      <div class="body"><div class="stack">
        <div class="field"><label>Tier Name *</label><input class="input" id="pt-name" placeholder="e.g. Internal" /></div>
        <div class="field"><label>Overhead %</label><input type="number" min="0" step="any" class="input" id="pt-pct" value="0" /></div>
      </div></div>
      <div class="foot">
        <button class="btn btn-secondary" data-act="close">Cancel</button>
        <button class="btn btn-primary" data-act="pt-save">Save Tier</button>
      </div>`);
  }

  function ptSave() {
    if (!requireAdmin('add a pricing tier')) return;
    const m = UI.topModal();
    const name = m.querySelector('#pt-name').value.trim();
    if (!name) { UI.toast('Tier name required', 'error'); return; }
    const pct = Number(m.querySelector('#pt-pct').value) || 0;
    if (rejectNegative(pct, 'Overhead %')) return;
    DB.run('INSERT INTO pricing_tiers (name, overhead_pct) VALUES (?,?)', [name, pct]);
    UI.closeDim(m.closest('.modal-dim'));
    UI.toast('Pricing tier added');
    refresh();
  }

  function editPricingTier(id) {
    const t = DB.row('SELECT * FROM pricing_tiers WHERE id=?', [id]);
    if (!t) return;
    UI.openModal(`
      <div class="head"><span class="modal-title">${ic('edit')} Edit Pricing Tier</span></div>
      <div class="body"><div class="stack">
        <div class="field"><label>Tier Name *</label><input class="input" id="pte-name" value="${esc(t.name)}" /></div>
        <div class="field"><label>Overhead %</label><input type="number" min="0" step="any" class="input" id="pte-pct" value="${esc(t.overhead_pct || 0)}" /></div>
        <div class="faint small">Renaming or re-percenting a tier does not touch bookings already billed under it — those keep the overhead percent snapshotted at save time (see a booking's Cost &amp; Time Breakdown).</div>
      </div></div>
      <div class="foot">
        <button class="btn btn-secondary" data-act="close">Cancel</button>
        <button class="btn btn-primary" data-act="pt-edit-save" data-id="${t.id}">Save Changes</button>
      </div>`);
  }

  function ptEditSave(id) {
    if (!requireAdmin('edit a pricing tier')) return;
    const m = UI.topModal();
    const name = m.querySelector('#pte-name').value.trim();
    if (!name) { UI.toast('Tier name required', 'error'); return; }
    const pct = Number(m.querySelector('#pte-pct').value) || 0;
    if (rejectNegative(pct, 'Overhead %')) return;
    DB.run('UPDATE pricing_tiers SET name=?, overhead_pct=? WHERE id=?', [name, pct, id]);
    UI.closeDim(m.closest('.modal-dim'));
    UI.toast('Pricing tier updated');
    refresh();
  }

  /* Same reasoning as retireGrant above: a tier billed on real bookings, or still assigned to a
     lab, must stay on those records — bookings keep their snapshotted tier_overhead_pct regardless
     — so it's retired rather than deleted once anything references it. Zero references (a mistyped
     entry, never assigned or billed) is the only case a real delete is offered. */
  async function retirePricingTier(id) {
    if (!requireAdmin('retire or delete a pricing tier')) return;
    const t = DB.row('SELECT name FROM pricing_tiers WHERE id=?', [id]);
    if (!t) return;
    const refs = DB.countTierRefs(id);

    if (!refs.total) {
      const ok = await UI.confirmModal(
        'Delete Pricing Tier',
        `"${esc(t.name)}" isn't assigned to any lab or billed on any booking, so there's no history to keep. Delete permanently?`,
        { danger: true, confirmText: 'Delete' }
      );
      if (!ok) return;
      // Explicit cleanup even though refs.total===0 already implies no group/booking points at
      // this tier — instrument_tier_rates isn't counted in countTierRefs (a rate override is
      // current pricing config, not history — same reasoning instrument_staff is excluded from
      // countInstrumentRefs), so a rate-overridden-but-otherwise-unused tier can still have rows.
      DB.run('DELETE FROM instrument_tier_rates WHERE tier_id=?', [id]);
      DB.run('DELETE FROM pricing_tiers WHERE id=?', [id]);
      UI.toast('Pricing tier deleted');
      refresh();
      return;
    }

    const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
    const where = [];
    if (refs.groups) where.push('assigned to ' + plural(refs.groups, 'lab/group'));
    if (refs.bookings) where.push('billed on ' + plural(refs.bookings, 'booking'));

    const ok = await UI.confirmModal(
      'Retire Pricing Tier',
      `"${esc(t.name)}" is ${where.join(', ')}. Those bookings keep the overhead percent they were billed at exactly as saved — retiring only labels it "(Retired)" and stops it being offered for new group assignments. Nothing is deleted, and you can restore it at any time.`,
      { confirmText: 'Retire' }
    );
    if (!ok) return;
    DB.setRetired('pricing_tiers', id, true);
    UI.toast(`${t.name} retired`);
    refresh();
  }

  function restorePricingTier(id) {
    if (!requireAdmin('restore a pricing tier')) return;
    const t = DB.row('SELECT name FROM pricing_tiers WHERE id=?', [id]);
    if (!t) return;
    DB.setRetired('pricing_tiers', id, false);
    UI.toast(`${t.name} restored`);
    refresh();
  }

  /* ---------------- Day Focus / Today Agenda Modal ---------------- */
  /* The agenda's content is built by one function so it can be built again: a dialog opened on
     top of the agenda (a milestone's status picker, Edit Milestone, Edit Booking) changes what the
     agenda lists, and refresh() — which every such dialog calls once it saves — re-renders the
     agenda's body in place instead of leaving the old statuses and titles on screen. */
  function todayAgendaStack() {
    const todayStr = UI.today();

    // Milestones due today
    const msToday = DB.rows(`
      SELECT m.*, p.title as project_title, p.id as project_id,
             (SELECT GROUP_CONCAT(pe.name, ', ') FROM milestone_owners mo JOIN people pe ON pe.id = mo.person_id WHERE mo.milestone_id = m.id) as owners
      FROM milestones m
      JOIN projects p ON p.id = m.project_id
      WHERE m.due_date = ?
      ORDER BY m.status = 'done', m.id ASC`, [todayStr]);

    // Meetings scheduled today
    const mtgsToday = DB.rows(`
      SELECT m.*, p.title as project_title, p.id as project_id
      FROM meetings m
      LEFT JOIN projects p ON p.id = m.project_id
      WHERE m.date = ?
      ORDER BY ${DB.timeOrder('m.start_time')}, m.id ASC`, [todayStr]);

    // Overdue milestones
    const msOverdue = DB.rows(`
      SELECT m.*, p.title as project_title, p.id as project_id
      FROM milestones m
      JOIN projects p ON p.id = m.project_id
      WHERE m.due_date < ? AND m.status != 'done'
      ORDER BY m.due_date ASC LIMIT 10`, [todayStr]);

    // Active projects snapshot
    const activeProjects = DB.rows(`
      SELECT p.*, pe.name as pi_name
      FROM projects p
      LEFT JOIN people pe ON pe.id = p.pi_id
      WHERE p.status = 'Active'
      ORDER BY p.updated_at DESC LIMIT 6`);

    return `
        <div class="stack">
          <!-- Milestones Section -->
          <div class="card" style="margin-top:0">
            <div class="row mb-8">
              <span class="card-title grow">${ic('target')} Milestones Due Today (${msToday.length})</span>
              ${ctx.project ? `<button class="btn btn-ghost btn-sm" data-act="add-milestone">${ic('plus')} Add</button>` : ''}
            </div>
            <div class="card-body">
              ${msToday.length ? msToday.map((m) => `
                <div class="row milestone-quick-row">
                  <span class="badge ${m.status === 'done' ? 'success' : m.status === 'in-progress' ? 'primary' : 'neutral'} clickable"
                        data-act="toggle-ms-status" data-id="${m.id}" data-tooltip="Click to set status">${esc(UI.msStatusLabel(m.status))}</span>
                  <div class="grow" style="cursor:pointer" data-goto="project" data-id="${esc(m.project_id)}">
                    <div style="font-weight:600">${esc(m.name)}</div>
                    <div class="faint small">${esc(m.project_title)}${m.owners ? ' · ' + esc(m.owners) : ''}</div>
                  </div>
                  <button class="btn btn-ghost btn-sm" data-act="edit-milestone" data-id="${m.id}" data-tooltip="Edit">${ic('edit')}</button>
                </div>`).join('') : '<div class="faint small">No deliverables or milestones scheduled to complete today.</div>'}
            </div>
          </div>

          <!-- Meetings Section -->
          <div class="card">
            <div class="row mb-8">
              <span class="card-title grow">${ic('calendar')} Bookings Today (${mtgsToday.length})</span>
              <button class="btn btn-ghost btn-sm" data-act="add-meeting">${ic('plus')} Log Booking</button>
            </div>
            <div class="card-body">
              ${mtgsToday.length ? mtgsToday.map((m) => `
                <div class="meeting-box mb-8 ${m.is_cancelled ? 'row-retired' : ''}">
                  <div class="row">
                    <span class="font-medium grow" ${m.project_id ? `style="cursor:pointer" data-goto="project" data-id="${esc(m.project_id)}"` : ''}>${esc(m.title)}${m.project_title ? ' (' + esc(m.project_title) + ')' : ''}${m.is_cancelled ? ' ' + UI.cancelledBadge(m) : ''}</span>
                    <button class="btn btn-ghost btn-sm" data-act="edit-booking" data-id="${m.id}">${ic('edit')}</button>
                  </div>
                  ${m.attendees ? `<div class="faint small mt-8"><strong>Attendees:</strong> ${esc(m.attendees)}</div>` : ''}
                  ${m.note ? `<div class="small muted mt-8 rte-content">${UI.noteHtml(m.note)}</div>` : ''}
                  ${m.actions ? `<div class="action-items mt-8"><span class="badge warning font-medium">Actions:</span> ${esc(m.actions)}</div>` : ''}
                </div>`).join('') : '<div class="faint small">No consultations scheduled for today.</div>'}
            </div>
          </div>

          <!-- Overdue Section -->
          ${msOverdue.length ? `
          <div class="card" style="border-left: 4px solid var(--danger)">
            <div class="card-title mb-8" style="color:var(--danger)">${ic('alert')} Overdue Action Items (${msOverdue.length})</div>
            <div class="card-body">
              ${msOverdue.map((m) => `
                <div class="row milestone-quick-row">
                  <span class="badge danger clickable" data-act="toggle-ms-status" data-id="${m.id}" data-tooltip="Click to set status">${UI.msStatusLabel('overdue')}</span>
                  <div class="grow" style="cursor:pointer" data-goto="project" data-id="${esc(m.project_id)}">
                    <div style="font-weight:600">${esc(m.name)}</div>
                    <div class="faint small">${esc(m.project_title)} · Due: <span style="color:var(--danger)">${UI.fmtDate(m.due_date)}</span></div>
                  </div>
                  <button class="btn btn-ghost btn-sm" data-act="edit-milestone" data-id="${m.id}">${ic('edit')}</button>
                </div>`).join('')}
            </div>
          </div>` : ''}

          <!-- Active Projects Snapshot -->
          <div class="card">
            <div class="card-title mb-8">${ic('folder')} Active Projects (${activeProjects.length})</div>
            <div class="card-body">
              <div class="grid cols-2">
                ${activeProjects.map((p) => `
                  <div class="instrument-box clickable" data-goto="project" data-id="${p.id}" data-tooltip="Open project">
                    <div class="font-medium">${esc(p.title)}</div>
                    <div class="faint small">PI: ${esc(p.pi_name || '—')} · ${esc(p.modality || 'Facility')}</div>
                  </div>`).join('')}
              </div>
            </div>
          </div>
        </div>`;
  }

  function openTodayModal() {
    const dateFormatted = UI.fmtLongDate(new Date());
    UI.openModal(`
      <div class="head">
        <span class="modal-title">${ic('calendar')} Today's Agenda &amp; Focus — ${esc(dateFormatted)}</span>
      </div>
      <div class="body" style="max-height:75vh">${todayAgendaStack()}</div>
      <div class="foot">
        <button class="btn btn-secondary" data-act="close">Close</button>
      </div>`, (m) => { m.dataset.agenda = 'today'; });
  }

  // Re-renders the body of Today's Agenda if it is open (under whatever is stacked on top of it),
  // keeping its scroll position.
  function refreshTodayAgenda() {
    const body = document.querySelector('.modal[data-agenda="today"] > .body');
    if (!body) return;
    const scroll = body.scrollTop;
    body.innerHTML = todayAgendaStack();
    body.scrollTop = scroll;
  }

  /* ---------------- Onboarding Tour (Multi-Screen Walkthrough) ---------------- */
  function startTour() {
    // The tour's steps open real dialogs and point at real cards (milestones, team, exports)
    // that simply don't exist yet on an empty, freshly-started real workspace — touring nothing
    // teaches nothing. Offer the demo sandbox instead, which always has data to point at. This
    // check only applies to the REAL app: a demo tab (window.IS_DEMO) always has data (db.js
    // seeds it on first boot), so it always falls through to the real tour below.
    if (!window.IS_DEMO && !hasAnyData()) {
      UI.openModal(`
        <div class="head"><span class="modal-title">${ic('compass')} Take the Tour on Practice Data</span></div>
        <div class="body"><div class="stack">
          <p>Your workspace is empty right now, so the guided tour would just be pointing at blank screens.</p>
          <p>Open the demo sandbox instead — a separate practice copy of the app, in its own tab, already filled with sample projects, milestones, and bookings for the tour to walk through. It cannot affect your real records.</p>
        </div></div>
        <div class="foot">
          <button class="btn btn-secondary" data-act="close">Not Now</button>
          <a class="btn btn-tour" href="?demo=1" target="_blank" rel="noopener noreferrer" data-act="close">${ic('play')} Open Demo Sandbox</a>
        </div>`);
      return;
    }

    // If no project exists, check first project ID
    const firstProj = DB.row('SELECT id FROM projects ORDER BY id ASC LIMIT 1');
    const pid = firstProj ? firstProj.id : 1;

    // Each step targets a real, stable element (data-tour anchors for project sub-sections;
    // '.modal' for dialog showcases the tour opens then auto-dismisses on advance). Project
    // sub-steps re-assert route:'project' so the milestone/field/file dialogs always have a
    // project in context.
    UI.startTour([
      {
        route: 'dashboard',
        sel: '.grid.cols-4',
        title: 'Facility Dashboard',
        body: 'Welcome to Core Facility Tracker! These tiles give you live counts — total and active projects, overdue milestones, and completed work — with the lists below showing what is due soon.'
      },
      {
        sel: '#app-sidebar',
        title: 'Sidebar Navigation & Collapse',
        body: 'Switch between Dashboard, Projects, People &amp; Labs, Instruments, Calendar, and Reports. Settings, the guided tour, and the user manual live in the footer at the bottom of the sidebar. The chevron at the top collapses the sidebar to widen your working canvas.'
      },
      {
        route: 'projects',
        sel: '.filter-bar',
        title: 'Projects Registry & Filters',
        body: 'Search across titles, codes, PIs, tags, and funding. Filter by Status, Priority, and Modality — and start a new project or export every project to one spreadsheet from here.'
      },
      {
        route: 'projects',
        action: () => newProject(),
        sel: '.modal',
        title: 'New Project Dialog',
        body: 'Initiate a project: title, status, priority, and PI — or register a brand-new PI inline. Editable dropdowns (Modality, Funding, Sample) each carry a "+ Add New" option that saves a facility-wide term on the spot.'
      },
      {
        route: 'project',
        projectId: pid,
        sel: '.project-header-card',
        title: 'Project Details & Grant Metadata',
        body: 'The header consolidates the PI, project code, timeline, status, and priority. The quick-status bar below flips a project through its lifecycle in one click.'
      },
      {
        route: 'project',
        projectId: pid,
        sel: '[data-tour="proj-milestones"]',
        title: 'Milestones & Deliverables',
        body: 'Each milestone shows its status (done, in-progress, pending, overdue), due date, assigned owners, and required instruments. Click a status dot or badge to open a picker and set its status directly.'
      },
      {
        action: () => addMilestone(),
        sel: '.modal',
        title: 'Add Milestone Dialog',
        body: 'Add a deliverable with a due date, then assign responsible people and the instruments it needs. Edits reuse this same dialog.'
      },
      {
        route: 'project',
        projectId: pid,
        sel: '[data-tour="proj-team"]',
        title: 'Team & Collaborators',
        body: 'Add PIs, postdocs, students, and technicians with their role on the project. The cards around this one cover assigned instruments, booking notes, files, and custom metadata fields.'
      },
      {
        action: () => addKV(),
        sel: '.modal',
        title: 'Custom Metadata Field Dialog',
        body: 'Attach any key/value your facility tracks — laser lines, objective NA, biosafety level, grant sub-account — as a custom field on the project.'
      },
      {
        action: () => addFile(),
        sel: '.modal',
        title: 'Attach File or Link Dialog',
        body: 'Link a protocol, a dataset on the NAS, or any external URL. Links render as tidy buttons on the project page.'
      },
      {
        route: 'project',
        projectId: pid,
        sel: '[data-tour="proj-exports"]',
        title: 'One-Click Report Generation',
        body: 'The XLSX, DOCX, and PDF buttons export official documentation in one click — multi-page paginated PDF reports with headers and page numbers, Word documents, and spreadsheets. Duplicate clones the whole project as a template.'
      },
      {
        route: 'people',
        sel: '.filter-bar',
        title: 'People, Labs & Researchers',
        body: 'A central registry of PIs, postdocs, students, and staff. The table below carries separate Lab / Group and Department columns, emails, and each person’s active project count.'
      },
      {
        action: () => addPerson(),
        sel: '.modal',
        title: 'Register Person Dialog',
        body: 'Register a researcher: Position / Role plus separate Lab / Group and Department dropdowns, each with a quick "+ Add New" mini-dialog for values you don\'t have yet.'
      },
      {
        route: 'instruments',
        sel: '.filter-bar',
        title: 'Core Instruments Inventory',
        body: 'Track microscopes and workstations — status (Available, In-use, Maintenance, Down), modality, location, and which projects currently use them. Filter by status or modality here.'
      },
      {
        action: () => addInstrument(),
        sel: '.modal',
        title: 'Add Instrument Dialog',
        body: 'Register a microscope or workstation with its modality, status, physical location, and configuration notes.'
      },
      {
        route: 'calendar',
        sel: '.cal-grid',
        title: 'Schedule & Milestone Calendar',
        body: 'A monthly grid combining milestone deadlines and scheduled facility consultations. Click any day to create a booking on it; use Prev / Next to move months.'
      },
      {
        action: () => newBooking(UI.today()),
        sel: '.modal',
        title: 'New Booking Dialog',
        body: 'Assign people and instruments from dropdowns that fill up with removable badges (hover for role / modality), register a new person mid-booking (the mint button), and write rich-text notes — bold, italics, bullets, and font sizes.'
      },
      {
        route: 'calendar',
        action: () => openTodayModal(),
        sel: '.modal',
        title: 'Today’s Agenda Dialog',
        body: 'A focused view of everything due or scheduled today — milestones and consultations — for a quick morning stand-up.'
      },
      {
        route: 'settings',
        sel: '[data-tour="settings-backup"]',
        title: 'Portable Data & Backups',
        body: 'Your whole facility database lives in this browser. Export a single-file JSON backup anytime, restore one, enable automatic daily backups, or point them at a silent folder. Theme and sample-data controls are on this page too.'
      }
    ]);
  }

})(window);
