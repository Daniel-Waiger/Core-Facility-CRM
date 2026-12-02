/* bridge.js — the in-app half of the assistant connector (window.Bridge).
 *
 * An AI assistant in Claude Desktop talks to a small helper program on the same computer
 * (connector/server.js). The helper holds no data and no rules: it hands each request to the tab
 * the person has open, and this file is what receives it. The bridge adds NO rule and NO write of
 * its own — every request ends in Commands.runExternal, which makes exactly the changes, under
 * exactly the rules, the dialogs do.
 *
 *   • It is OFF until the person turns it on in Settings (Assistant Connection), and it connects
 *     only from the tab that may write (DB.isReadOnly false).
 *   • It reaches the helper with fetch + Server-Sent Events on http://127.0.0.1:<port>, paired with
 *     a code the helper checks. From a public page the browser first asks the person for "local
 *     network access"; that is the browser's prompt, not ours.
 *   • A lookup runs at once. A dry run runs at once and writes nothing. Any other request is a
 *     change, and a change needs the person's yes: the approval dialog shows what was asked and
 *     what a dry run says would happen, and only Allow runs it for real.
 *   • trusted.admin is ALWAYS false, whatever Admin Mode is in this tab. A billing decision stays
 *     in the app.
 *   • Requests are handled strictly one at a time.
 *
 * Whatever the assistant sends is untrusted text. Every string that reaches the page is escaped;
 * nothing from a request is used as HTML, a selector, a data-act, or looked up on anything but
 * Commands.
 */
(function (global) {
  'use strict';

  const DEFAULT_PORT = 47821;
  const BACKOFF_FIRST = 2000;
  const BACKOFF_MAX = 30000;
  // The helper gives up on a request after 5 minutes. This side lets go a little sooner, so a late
  // "Allow" can never make a change the assistant has already been told did not happen.
  const ASK_TIMEOUT_MS = 290 * 1000;
  const PROBE_TIMEOUT_MS = 4000;
  // A tab that has only just opened believes it may write until the multi-tab guard has heard from
  // an older tab (a few milliseconds, normally). At boot the bridge waits this long first, so a
  // second tab on the same database never connects for an instant and pushes the first one off.
  const SETTLE_MS = 1000;
  const MAX_TEXT = 300;

  const KEY_ON = 'assistant-bridge';
  const KEY_PORT = 'assistant-bridge-port';
  const KEY_CODE = 'assistant-bridge-code';

  const STATUS_TEXT = {
    off: 'Off. The assistant cannot see or change anything.',
    connecting: 'Connecting to the helper… If your browser asks to allow access to devices on your local network, choose Allow.',
    connected: 'Connected. The assistant can look things up; every change waits for your approval here.',
    blocked: 'Your browser blocked the connection. Allow this site to access devices on your local network (the padlock icon in the address bar), then turn the connection on again.',
    'wrong-code': 'The helper did not accept the pairing code. Enter the code the helper shows and save, or turn the connection off and on.',
    'no-helper': 'The helper is not running on this port. Start it from Claude Desktop, and this page connects on its own.',
    'read-only': 'This tab is read-only because the database is open in another tab, so it is not connected. The assistant can connect from the other tab.',
    replaced: 'Another browser tab took over the connection. Turn the connection off and on here to take it back.'
  };

  let status = 'off';
  let generation = 0;          // bumped by start() and stop(); a loop belonging to an older one ends
  let wake = null;             // resolves the loop's current sleep early
  let stream = null;           // { abort(reason) } for the open event stream
  let chain = Promise.resolve();   // requests are handled strictly one at a time
  let active = null;           // the request being handled: { id, cancelled, closers }
  const listeners = [];

  const UI = () => global.UI;
  const esc = (s) => global.UI.esc(s);

  /* ---------------- Settings (this browser only) ---------------- */

  function enabled() { return UI().storage.getItem(KEY_ON) === '1'; }
  function port() {
    const n = Number(UI().storage.getItem(KEY_PORT));
    return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : DEFAULT_PORT;
  }
  function code() { return UI().storage.getItem(KEY_CODE) || ''; }
  const base = () => 'http://127.0.0.1:' + port();

  function setStatus(next) {
    if (status === next) return;
    status = next;
    listeners.slice().forEach((fn) => { try { fn(status); } catch (e) { console.error(e); } });
  }

  function sleep(ms, gen) {
    return new Promise((resolve) => {
      const t = setTimeout(done, ms);
      function done() { clearTimeout(t); if (wake === done) wake = null; resolve(); }
      wake = done;
      if (gen !== generation) done();
    });
  }

  /* ---------------- Connecting ---------------- */

  // The browser does not say why a fetch to the helper failed. The one thing it does expose is the
  // "local network access" permission, on the browsers that have it: when that is denied, the
  // failure is the browser's doing. Otherwise a failed fetch is reported as "no helper".
  async function whyUnreachable() {
    try {
      if (navigator.permissions && navigator.permissions.query) {
        const p = await navigator.permissions.query({ name: 'local-network-access' });
        if (p && p.state === 'denied') return 'blocked';
      }
    } catch (_) { /* a browser without this permission: nothing more can be told apart */ }
    return 'no-helper';
  }

  // Is anything answering on the port? `no-cors` makes the answer opaque but still settles when the
  // helper is there, and rejects when it is not — which is all this needs, and it works even when
  // the page may not read the response (the helper gives no cross-origin read without the code).
  async function probe() {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), PROBE_TIMEOUT_MS);
    try {
      await fetch(base() + '/hello', { mode: 'no-cors', cache: 'no-store', signal: ctl.signal });
      return true;
    } catch (_) {
      return false;
    } finally {
      clearTimeout(t);
    }
  }

  // One attempt: resolves to why it ended — 'closed' (it had connected), 'no-helper', 'blocked',
  // 'wrong-code', 'replaced', 'read-only' or 'stopped'.
  async function connectOnce(gen) {
    if (!(await probe())) return whyUnreachable();
    if (gen !== generation) return 'stopped';

    const ctl = new AbortController();
    let why = 'closed';
    let watcher = null;
    const handle = { abort(reason) { why = reason || 'stopped'; ctl.abort(); } };
    let res;
    try {
      res = await fetch(base() + '/events?token=' + encodeURIComponent(code()), { cache: 'no-store', signal: ctl.signal });
    } catch (_) {
      // The helper is there (the probe just reached it) but its answer could not be read. Without
      // the right code it sends no cross-origin headers, so a refusal looks exactly like this.
      return gen === generation ? 'wrong-code' : 'stopped';
    }
    if (res.status === 401) return 'wrong-code';
    if (!res.ok || !res.body) return 'no-helper';
    if (gen !== generation) { ctl.abort(); return 'stopped'; }

    stream = handle;
    setStatus('connected');
    // A tab that turns read-only while connected lets go: only the writing tab may be connected.
    watcher = setInterval(() => { if (global.DB && global.DB.isReadOnly) handle.abort('read-only'); }, 2000);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let at;
        while ((at = buffer.search(/\r?\n\r?\n/)) >= 0) {
          const block = buffer.slice(0, at);
          buffer = buffer.slice(at).replace(/^\r?\n\r?\n/, '');
          const ev = parseBlock(block);
          if (!ev) continue;
          if (ev.event === 'replaced') { handle.abort('replaced'); break; }
          if (ev.event === 'cancel') { cancelRequest(ev.data && ev.data.id); continue; }
          if (ev.event === 'message') enqueue(ev.data);
        }
      }
    } catch (_) { /* aborted, or the connection dropped */ }
    finally {
      clearInterval(watcher);
      if (stream === handle) stream = null;
      // Nobody is waiting for an answer any more: a request still on screen is withdrawn.
      cancelActive();
    }
    return gen === generation ? why : 'stopped';
  }

  function parseBlock(block) {
    let event = 'message';
    const data = [];
    block.split(/\r?\n/).forEach((line) => {
      if (line.startsWith(':')) return;
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    });
    if (!data.length) return null;
    try { return { event, data: JSON.parse(data.join('\n')) }; } catch (_) { return null; }
  }

  async function loop(gen, settle) {
    let delay = BACKOFF_FIRST;
    if (settle) {
      setStatus('connecting');
      await sleep(SETTLE_MS, gen);
    }
    while (gen === generation) {
      if (global.DB && global.DB.isReadOnly) { setStatus('read-only'); await sleep(2000, gen); continue; }
      if (!code()) { setStatus('wrong-code'); await sleep(BACKOFF_MAX, gen); continue; }
      if (status === 'off' || status === 'read-only') setStatus('connecting');
      const outcome = await connectOnce(gen);
      if (gen !== generation) return;
      if (outcome === 'replaced') { setStatus('replaced'); return; }
      if (outcome === 'closed') { delay = BACKOFF_FIRST; setStatus('connecting'); }
      else setStatus(outcome);
      await sleep(delay, gen);
      if (outcome !== 'closed') delay = Math.min(delay * 2, BACKOFF_MAX);
    }
  }

  /* ---------------- Public controls ---------------- */

  // Connect, if the person has turned the connection on. Safe to call at any time. `atBoot` is for
  // the app opening: it gives the multi-tab guard a moment to say whether this tab may write.
  function start(opts) {
    stop();
    if (!enabled()) { setStatus('off'); return; }
    const gen = generation;
    loop(gen, !!(opts && opts.atBoot));
  }

  // Disconnect and stop retrying. Does not change the stored on/off choice (setEnabled does).
  function stop() {
    generation += 1;
    if (stream) stream.abort('stopped');
    if (wake) wake();
    cancelActive();
    setStatus('off');
  }

  function setEnabled(on) {
    UI().storage.setItem(KEY_ON, on ? '1' : '0');
    start();
  }

  function saveSettings({ port: p, code: c }) {
    if (p !== undefined) UI().storage.setItem(KEY_PORT, String(p));
    if (c !== undefined) UI().storage.setItem(KEY_CODE, String(c));
    if (enabled()) start();
  }

  /* ---------------- Handling one request ---------------- */

  function enqueue(call) {
    chain = chain.then(() => handleCall(call)).catch((e) => console.error('Assistant request failed', e));
  }

  function newActive(id) {
    return { id, cancelled: false, withdrawn: false, closers: new Set(), timer: null };
  }

  function cancelActive() {
    if (!active) return;
    active.cancelled = true;
    active.closers.forEach((close) => { try { close(); } catch (_) { /* already closed */ } });
  }

  // The helper gave up on this request (its own timeout): nobody is waiting for an answer.
  function cancelRequest(id) {
    if (!active || active.id !== id) return;
    active.withdrawn = true;
    cancelActive();
  }

  const declined = (name) => ({ ok: false, command: name, errors: [{ code: 'declined', message: 'The person did not allow this change.' }] });
  const failure = (name, code, message) => ({ ok: false, command: name, errors: [{ code, message }] });

  async function postResult(id, result) {
    try {
      await fetch(base() + '/result', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + code(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, result })
      });
    } catch (e) {
      console.error('Could not send the answer to the helper', e);
    }
  }

  async function handleCall(call) {
    if (!call || typeof call.id !== 'string' || typeof call.name !== 'string') return;
    const state = newActive(call.id);
    active = state;
    let result;
    try {
      result = await execute(state, call.name, call.input, call.dryRun === true);
    } catch (e) {
      console.error('Assistant request failed', e);
      result = failure(call.name, 'internal-error', 'The app could not run this request.');
    } finally {
      clearTimeout(state.timer);
      active = null;
    }
    // A request the helper withdrew (its own timeout) has nobody waiting for the answer.
    if (state.withdrawn) return;
    await postResult(call.id, result);
  }

  async function execute(state, name, rawInput, dryRun) {
    const Commands = global.Commands;
    if (!Commands) return failure(name, 'internal-error', 'The command layer is not loaded.');
    const index = new Map(Commands.list().map((c) => [c.name, c]));
    const def = index.get(name);
    if (!def) return failure(name, 'unknown-command', 'There is no command named "' + String(name).slice(0, 100) + '".');
    const input = rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) ? rawInput : {};
    const trusted = { admin: false };

    if (def.readOnly) return Commands.runExternal(name, input, {}, trusted);
    if (dryRun) return Commands.runExternal(name, input, { dryRun: true }, trusted);

    // A change. First what it WOULD do; a refusal or a question for the assistant needs no yes.
    const dry = await Commands.runExternal(name, input, { dryRun: true }, trusted);
    if (!dry.ok) return dry;

    state.timer = setTimeout(cancelActive, ASK_TIMEOUT_MS);
    const wouldAsk = Array.isArray(dry.wouldAsk) ? dry.wouldAsk : [];
    const danger = !!def.destructive || wouldAsk.some((q) => q && q.danger);
    const yes = await askPerson(state, def, input, dry, wouldAsk, danger);
    if (state.withdrawn) return declined(name);
    if (!yes || state.cancelled) return declined(name);

    // The yes covers exactly the questions the dialog showed, each once. Anything else the real run
    // asks (the records changed while the person was deciding) is put to them in its own dialog.
    const remaining = wouldAsk.map(questionKey);
    const approve = async (confirm) => {
      const at = remaining.indexOf(questionKey(confirm));
      if (at >= 0) { remaining.splice(at, 1); return true; }
      return askConfirmation(state, confirm);
    };
    const result = await Commands.runExternal(name, input, {}, { admin: false, approve });
    if (result.ok) {
      UI().toast('Assistant: ' + (result.message || def.title));
      if (global.App && typeof global.App.refresh === 'function') global.App.refresh();
    }
    return result;
  }

  // The same identity the command layer binds a yes to: code, title and message together.
  const questionKey = (c) => [c.code, c.title, c.message].join('\u0000');

  /* ---------------- The approval dialog ---------------- */

  const clip = (s) => (s.length > MAX_TEXT ? s.slice(0, MAX_TEXT) + '…' : s);

  // Cheap name lookups for the ids a request carries, so the person reads a name and not a number.
  const LOOKUPS = new Map([
    ['people', 'SELECT name FROM people WHERE id=?'],
    ['instruments', 'SELECT name FROM instruments WHERE id=?'],
    ['projects', "SELECT title || ' (' || code || ')' AS name FROM projects WHERE id=?"],
    ['grants', 'SELECT name FROM grants WHERE id=?'],
    ['milestones', 'SELECT name FROM milestones WHERE id=?'],
    ['meetings', "SELECT title || ', ' || date AS name FROM meetings WHERE id=?"],
    ['pricing_tiers', 'SELECT name FROM pricing_tiers WHERE id=?']
  ]);
  const KIND_BY_KEY = new Map([
    ['personId', 'people'], ['piId', 'people'], ['staffId', 'people'], ['trainerId', 'people'],
    ['attendeeIds', 'people'], ['staffIds', 'people'], ['userIds', 'people'], ['supervisorIds', 'people'], ['ownerIds', 'people'],
    ['instrumentId', 'instruments'], ['instrumentIds', 'instruments'],
    ['projectId', 'projects'], ['grantId', 'grants'], ['tierId', 'pricing_tiers']
  ]);
  // What a bare `id` means depends on the command, and inside a booking's two line lists on the list.
  const KIND_BY_DOMAIN = new Map([
    ['people', 'people'], ['instruments', 'instruments'], ['projects', 'projects'],
    ['grants', 'grants'], ['milestones', 'milestones'], ['bookings', 'meetings']
  ]);
  const KIND_BY_LIST = new Map([['instruments', 'instruments'], ['staff', 'people']]);

  function nameOf(kind, id) {
    if (!kind || !Number.isInteger(id)) return String(id);
    const sql = LOOKUPS.get(kind);
    let row = null;
    try { row = global.DB.row(sql, [id]); } catch (_) { /* a lookup that fails just shows the number */ }
    return row && row.name ? row.name + ' (#' + id + ')' : '#' + id + ' (not on record)';
  }

  // One value as a short line of plain text (escaped by whoever renders it).
  function show(value, kind, listKind) {
    if (value === null || value === undefined) return '(none)';
    if (typeof value === 'boolean') return value ? 'Yes' : 'No';
    if (typeof value === 'number') return nameOf(kind, value);
    if (typeof value === 'string') return value === '' ? '(blank)' : value;
    if (Array.isArray(value)) {
      if (!value.length) return '(none)';
      return value.map((v) => (v && typeof v === 'object' ? '{ ' + show(v, kind, listKind) + ' }' : show(v, kind, listKind))).join(', ');
    }
    if (typeof value === 'object') {
      return Object.keys(value).map((k) => {
        const kk = k === 'id' ? listKind : KIND_BY_KEY.get(k);
        return k + ': ' + show(value[k], kk, null);
      }).join(', ');
    }
    return String(value);
  }

  function inputRows(commandName, input) {
    const domain = String(commandName).split('.')[0];
    return Object.keys(input).map((key) => {
      const value = input[key];
      let kind = KIND_BY_KEY.get(key) || null;
      let listKind = null;
      if (key === 'id') kind = KIND_BY_DOMAIN.get(domain) || null;
      if (KIND_BY_LIST.has(key)) listKind = KIND_BY_LIST.get(key);
      return { key, text: clip(show(value, kind, listKind)) };
    });
  }

  function totalRows(data) {
    if (!data || typeof data !== 'object') return [];
    const rows = [];
    const money = (v) => (typeof v === 'number' && isFinite(v) ? UI().fmtMoney(v) : null);
    [['subtotal', 'Subtotal'], ['totalBeforeTax', 'Total Before Tax'], ['total', 'Total']].forEach(([k, label]) => {
      const m = money(data[k]);
      if (m !== null) rows.push({ key: label, text: m });
    });
    if (Array.isArray(data.dates) && data.dates.length > 1) rows.push({ key: 'Bookings Created', text: String(data.dates.length) });
    return rows;
  }

  const rowHtml = (r) => `<div class="ar-row"><div class="ar-k">${esc(r.key)}</div><div class="ar-v">${esc(r.text)}</div></div>`;

  function approvalHtml(def, input, dry, wouldAsk, danger) {
    const ic = global.UI.icon;
    const asked = inputRows(def.name, input);
    const totals = totalRows(dry.data);
    return `
      <div class="head"><span class="modal-title">${ic(danger ? 'alert' : 'sparkles')} Assistant Request</span></div>
      <div class="body"><div class="stack">
        <div class="ar-command">${esc(def.title)}${def.destructive ? ' <span class="badge danger">Removes or cancels something</span>' : ''}</div>
        <div>
          <div class="ar-heading">What Was Asked</div>
          ${asked.length ? `<div class="ar-list">${asked.map(rowHtml).join('')}</div>` : '<div class="faint small">Nothing else was specified.</div>'}
        </div>
        <div>
          <div class="ar-heading">What Will Happen</div>
          <div class="ar-happen">${esc(dry.message || def.title)}</div>
          ${totals.length ? `<div class="ar-list">${totals.map(rowHtml).join('')}</div>` : ''}
        </div>
        ${wouldAsk.length ? `
        <div>
          <div class="ar-heading">Allowing This Also Answers Yes To</div>
          ${wouldAsk.map((q) => `<div class="ar-question${q.danger ? ' danger' : ''}"><div class="ar-question-title">${esc(q.title)}</div><div class="ar-question-text">${esc(q.message)}</div></div>`).join('')}
        </div>` : ''}
        <div class="faint small">Requested by the assistant. Nothing changes unless you choose Allow.</div>
      </div></div>
      <div class="foot">
        <button class="btn ${danger ? 'btn-danger' : 'btn-secondary'}" data-act="no">Deny</button>
        <button class="btn ${danger ? 'btn-secondary' : 'btn-primary'}" data-act="yes">Allow</button>
      </div>`;
  }

  // Resolves true only on Allow. Deny, Esc, a click outside, navigating away (every open dialog is
  // closed) and silence all resolve false, and each leaves nothing behind.
  function askPerson(state, def, input, dry, wouldAsk, danger) {
    return new Promise((resolve) => {
      let settled = false;
      let dim = null;
      const settle = (answer) => {
        if (settled) return;
        settled = true;
        state.closers.delete(close);
        resolve(answer);
      };
      const close = () => { if (dim) UI().closeDim(dim); settle(false); };
      state.closers.add(close);
      if (state.cancelled) { settle(false); return; }
      UI().openModal(approvalHtml(def, input, dry, wouldAsk, danger), (m, d) => {
        dim = d;
        m.querySelector('[data-act="no"]').onclick = () => { UI().closeDim(dim); settle(false); };
        m.querySelector('[data-act="yes"]').onclick = () => { UI().closeDim(dim); settle(true); };
      }, () => settle(false));
    });
  }

  // A question the dialog did not show. Asked plainly, so the person always answers what is
  // actually being done.
  function askConfirmation(state, confirm) {
    if (state.cancelled) return Promise.resolve(false);
    const answer = UI().confirmModal(esc(confirm.title), esc(confirm.message), {
      danger: !!confirm.danger, confirmText: confirm.confirmText, cancelText: confirm.cancelText || 'Cancel'
    });
    const top = UI().topModal();
    const dim = top ? top.closest('.modal-dim') : null;
    const close = () => {
      if (!dim || !dim.isConnected) return;
      const dismissed = dim._onDismiss;
      UI().closeDim(dim);
      if (dismissed) dismissed();
    };
    state.closers.add(close);
    return answer.then((v) => { state.closers.delete(close); return v === true; });
  }

  /* ---------------- For the Settings card ---------------- */

  function describe(s) { return STATUS_TEXT[s || status] || ''; }

  global.Bridge = {
    start, stop, setEnabled, saveSettings,
    status: () => status,
    enabled, port, code,
    describe,
    onChange(fn) { listeners.push(fn); },
    DEFAULT_PORT
  };
})(window);
