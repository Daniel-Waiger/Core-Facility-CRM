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
 *   • Anything can listen on a port, so before the tab sends the helper anything it makes the helper
 *     PROVE it knows the pairing code (a challenge–response with HMAC-SHA-256; the steps are in
 *     connector/README.md). The pairing code itself is never sent, to anyone. Only after the proof
 *     does the tab send a token made from the code and the helper's one-use challenge, in an
 *     Authorization header, and that token is good only while the event stream it opened stays open.
 *     Web Crypto exists only on a secure page (https, localhost, 127.0.0.1); where it is missing the
 *     bridge says so and does not connect, rather than fall back to anything weaker.
 *   • It reaches the helper with fetch (the event stream is read with fetch too) on
 *     http://127.0.0.1:<port>. From a public page the browser first asks the person for "local
 *     network access"; that is the browser's prompt, not ours.
 *   • A lookup runs at once. A dry run runs at once and writes nothing. Any other request is a
 *     change, and a change needs the person's yes: the approval dialog shows what was asked, in full,
 *     and what a dry run says would happen, and only Allow runs it for real.
 *   • trusted.admin (owner's ruling A2): true for a request only while the person has switched on "Let the
 *     Assistant Request Admin Changes" in Settings AND Admin Mode is on in this tab at that moment. The bridge
 *     decides it per request from the app's own state (trustedNow), never from anything in the request, and
 *     again when the person presses Allow, so a switch turned off while the dialog was open refuses the
 *     request (admin-required). It makes nothing easier: every change, with or without Admin Mode, still waits
 *     for an Allow in the approval dialog; there is no setting, flag or path that runs a change without one.
 *     What needs Admin Mode is the command layer's rule (h.admin); the bridge only says whether it is on.
 *   • Contact details (email, mobile, Work ID, ORCID iD, Other ID) are hidden from the assistant unless a
 *     person with Admin Mode has switched that on in Settings (owner's ruling D1). The bridge holds no rule
 *     about it: it passes the choice as trusted.contacts, and what runExternal returns is already minimised,
 *     so that is what it posts. The approval dialog (and the toast) read Commands.forPerson(result), the
 *     full text, because a question that quotes an email is for the person. forPerson is never an argument
 *     of postResult: test/unit/commands-data-minimisation.test.js reads this file to check it.
 *   • Requests are handled strictly one at a time, and only a few may wait.
 *   • Hidden characters (owner's ruling H1): the command layer stores them as "_" and reports it in
 *     the result's `hiddenCharacters`. The bridge only COUNTS the requests that carried any (a real
 *     run and a dry run alike, once per request), says so in the approval dialog, and at the third
 *     one declines it and everything queued, turns the connection off and marks it suspended. A
 *     suspended connection is switched back on only by a person with Admin Mode (app.js asks for
 *     it). The count and the mark live in this browser's storage, so a reload resets neither. This
 *     is its own on/off state, not a rule or a write about records. Each request it counts also
 *     gets its Security Flags row, whatever becomes of it (denied, refused, the third strike): it
 *     asks the command layer for it (Commands.recordExternalFlag) and writes nothing itself.
 *
 * Whatever the assistant sends is untrusted text. Every string that reaches the page is escaped;
 * nothing from a request is used as HTML, a selector, a data-act, or looked up on anything but
 * Commands.
 */
(function (global) {
  'use strict';

  const DEFAULT_PORT = 47821;
  const APP_ID = 'core-facility-connector';
  // Every duration in one place. The helper gives up on a request after 5 minutes; this side lets go
  // a little sooner, so a late "Allow" can never make a change the assistant has already been told
  // did not happen. Nothing here is a setting for a person, and nothing on the page can change it:
  // `Bridge.timing` hands out a frozen copy. The tests shorten them through `Bridge.setTiming`, which
  // exists only in a page whose test harness set `window.__CFT_TEST_HOOKS__` BEFORE this file loaded.
  const TIMING = {
    askTimeoutMs: 290 * 1000,
    denyCooldownMs: 3000,        // after a Deny, the next request's dialog waits this long
    allowDelayMs: 1000,          // Allow ignores the person for this long after the dialog appears
    replacedRetryMs: 30 * 1000,  // after another tab took the connection, try again this slowly
    backoffFirstMs: 2000,
    backoffMaxMs: 30 * 1000,
    probeTimeoutMs: 4000,
    resultRetryMs: [300, 900, 2000],   // after a failed answer to the helper, wait this long before each new try
    // A tab that has only just opened believes it may write until the multi-tab guard has heard
    // from an older tab (a few milliseconds, normally). At boot the bridge waits this long first, so
    // a second tab on the same database never connects for an instant and pushes the first one off.
    settleMs: 1000
  };
  const MAX_WAITING = 3;                 // requests allowed to wait behind the one being handled
  const MAX_EVENT = 2 * 1024 * 1024;     // one event, and the buffer that holds a partial one
  const MAX_HELLO = 4096;

  const KEY_ON = 'assistant-bridge';
  const KEY_PORT = 'assistant-bridge-port';
  const KEY_CODE = 'assistant-bridge-code';
  const KEY_FLAGGED = 'assistant-bridge-flagged';        // how many requests carried hidden characters
  const KEY_SUSPENDED = 'assistant-bridge-suspended';    // '1' once the limit was reached
  const KEY_CONTACTS = 'assistant-bridge-contacts';      // '1' once a person with Admin Mode has let the assistant see contact details
  const KEY_ADMIN = 'assistant-bridge-admin';            // '1' once a person with Admin Mode has let the assistant REQUEST admin changes (ruling A2)
  const KEY_ADMIN_MODE = 'admin-mode';                   // the app's own Admin Mode switch, read here and never written
  const FLAG_LIMIT = 3;

  const STATUS_TEXT = {
    off: 'Off. The assistant cannot see or change anything.',
    connecting: 'Connecting to the helper… If your browser asks to allow access to devices on your local network, choose Allow.',
    connected: 'Connected. The assistant can look things up; every change waits for your approval here.',
    blocked: 'Your browser blocked the connection. Allow this site to access devices on your local network (the padlock icon in the address bar), then turn the connection on again.',
    'wrong-code': 'Whatever answers on this port did not prove it knows your pairing code, so nothing was sent to it. Either the code you entered is not the one you gave the extension in Claude Desktop, or the program on this port is not the helper. Check the code and the port, then save.',
    'no-helper': 'The helper is not running on this port. Start it from Claude Desktop, and this page connects on its own.',
    'read-only': 'This tab is read-only because the database is open in another tab, so it is not connected. The assistant can connect from the other tab.',
    replaced: 'Another browser tab took over the connection. This tab tries to take it back every 30 seconds; turn the connection off here to stop that.',
    suspended: 'The connection was turned off because the assistant sent hidden characters three times. Turn on Admin Mode to turn it back on.',
    'needs-web-address': 'The connection needs this app to be opened from a web address (https://, or http://localhost), not as a file on your computer. Open it from a web address, then turn the connection on again.'
  };

  let status = 'off';
  let generation = 0;          // bumped by start() and stop(); a loop belonging to an older one ends
  let wake = null;             // resolves the loop's current sleep early
  let stream = null;           // { abort(reason) } for the open event stream
  let chain = Promise.resolve();   // requests are handled strictly one at a time
  let queued = 0;              // requests accepted and not yet answered: the one being handled and those behind it
  let active = null;           // the request being handled: { id, cancelled, closers }
  let denyUntil = 0;           // no approval dialog opens before this time (after a Deny)
  const listeners = [];

  const UI = () => global.UI;
  const esc = (s) => global.UI.esc(s);

  /* ---------------- Settings (this browser only) ---------------- */

  function suspended() { return UI().storage.getItem(KEY_SUSPENDED) === '1'; }
  function flaggedCount() { const n = Number(UI().storage.getItem(KEY_FLAGGED)); return Number.isInteger(n) && n > 0 ? n : 0; }
  function enabled() { return UI().storage.getItem(KEY_ON) === '1' && !suspended(); }
  function port() {
    const n = Number(UI().storage.getItem(KEY_PORT));
    return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : DEFAULT_PORT;
  }
  function code() { return UI().storage.getItem(KEY_CODE) || ''; }
  // Contact details (email, mobile, Work ID, ORCID iD, Other ID) are hidden from the assistant unless this
  // is on (owner's ruling D1). The bridge only keeps the choice and hands it to the command layer with every
  // request; what is hidden, and how, is decided there (Commands.runExternal), never here. Read afresh for each
  // request, so a change in Settings applies to the next one without reconnecting.
  function contactsAllowed() { return UI().storage.getItem(KEY_CONTACTS) === '1'; }
  function setContactsAllowed(on) { UI().storage.setItem(KEY_CONTACTS, on ? '1' : '0'); }
  // "Let the Assistant Request Admin Changes" (owner's ruling A2): off by default. On its own it opens nothing: the assistant has
  // Admin Mode for a request only while Admin Mode is ALSO on in this tab, and every change still waits for the person's Allow.
  function adminRequestsAllowed() { return UI().storage.getItem(KEY_ADMIN) === '1'; }
  function setAdminRequestsAllowed(on) { UI().storage.setItem(KEY_ADMIN, on ? '1' : '0'); }
  const adminModeOn = () => UI().storage.getItem(KEY_ADMIN_MODE) === '1';
  // What the command layer is told about this request, read afresh every time it is asked (each dry run, the real run): `admin`
  // is the AND of the two switches, from this app's own storage, and nothing a request carries can say otherwise.
  const trustedNow = () => ({ admin: adminRequestsAllowed() && adminModeOn(), contacts: contactsAllowed() });
  // Whether a localStorage key (a `storage` event from another tab) is one of this card's settings, so that the card can say what is stored.
  // Admin Mode itself is one: the admin control is drawn disabled while it is off.
  const SETTING_KEYS = [KEY_ON, KEY_PORT, KEY_CODE, KEY_FLAGGED, KEY_SUSPENDED, KEY_CONTACTS, KEY_ADMIN, KEY_ADMIN_MODE];
  // A storage event names the key as it is stored: the demo sandbox's own have the prefix js/ui.js gives them.
  const isSettingKey = (key) => key === null || SETTING_KEYS.map((k) => (global.IS_DEMO ? 'demo:' + k : k)).includes(key);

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

  /* ---------------- Proving the helper (Web Crypto) ---------------- */

  const hasCrypto = () => !!(global.crypto && global.crypto.subtle && global.crypto.getRandomValues);
  const hex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
  const randomHex = (bytes) => hex(global.crypto.getRandomValues(new Uint8Array(bytes)));
  const HEX64 = /^[0-9a-f]{64}$/;

  async function hmacHex(secret, message) {
    const enc = new TextEncoder();
    const key = await global.crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return hex(await global.crypto.subtle.sign('HMAC', key, enc.encode(message)));
  }

  // Compares two hex strings without stopping at the first difference.
  function sameHex(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return diff === 0;
  }

  // The two directions carry different labels, so neither proof can be replayed as the other, and
  // both name the port, so a stand-in on another port cannot relay a real helper's answers.
  const helperProofOf = (secret, p, nonce) => hmacHex(secret, 'cft-helper-v1|' + p + '|' + nonce);
  const tabTokenOf = (secret, p, challenge) => hmacHex(secret, 'cft-tab-v1|' + p + '|' + challenge);

  // Reads at most `max` characters of a response body, then lets go of the rest.
  async function readCapped(res, max) {
    if (!res.body) return '';
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let text = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      if (text.length > max) { try { await reader.cancel(); } catch (_) { /* gone */ } return null; }
    }
    return text;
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

  // Is anything answering on the port at all? `no-cors` makes the answer opaque but still settles
  // when something is there and rejects when nothing is. It sends nothing but a bare GET.
  async function probe(root) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), TIMING.probeTimeoutMs);
    try {
      await fetch(root + '/hello', { mode: 'no-cors', cache: 'no-store', signal: ctl.signal });
      return true;
    } catch (_) {
      return false;
    } finally {
      clearTimeout(t);
    }
  }

  // Sends the helper a random nonce — nothing derived from the code — and reads its answer.
  // Resolves to the parsed answer, or null when something answered that is not a readable 200.
  // Rejects when no answer could be read at all.
  async function askHello(root, nonce) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), TIMING.probeTimeoutMs);
    try {
      const res = await fetch(root + '/hello?nonce=' + nonce, { cache: 'no-store', signal: ctl.signal });
      if (!res.ok) { ctl.abort(); return null; }
      const text = await readCapped(res, MAX_HELLO);
      if (text === null) return null;
      try { const obj = JSON.parse(text); return obj && typeof obj === 'object' ? obj : null; } catch (_) { return null; }
    } finally {
      clearTimeout(t);
    }
  }

  // One attempt: resolves to why it ended — 'closed' (it had connected), 'retry', 'no-helper',
  // 'blocked', 'wrong-code', 'replaced', 'read-only' or 'stopped'.
  async function connectOnce(gen) {
    const portNow = port();
    const secret = code();
    const root = 'http://127.0.0.1:' + portNow;

    // 1. Make the listener prove it knows the code. Until it has, it is sent nothing derived from it.
    const nonce = randomHex(32);
    let hello;
    try {
      hello = await askHello(root, nonce);
    } catch (_) {
      // No answer could be read. Either nothing is there (or the browser blocked it), or something
      // is there that is not our helper (ours always lets the page read its answer).
      if (!(await probe(root))) return whyUnreachable();
      return gen === generation ? 'wrong-code' : 'stopped';
    }
    if (gen !== generation) return 'stopped';
    if (!hello || hello.app !== APP_ID || !HEX64.test(String(hello.proof)) || !HEX64.test(String(hello.challenge))) return 'wrong-code';
    if (!sameHex(await helperProofOf(secret, portNow, nonce), hello.proof)) return 'wrong-code';
    if (gen !== generation) return 'stopped';

    // 2. Only now: a token made from the code and the challenge, in a header, for this stream only.
    const bearer = hello.challenge + '.' + await tabTokenOf(secret, portNow, hello.challenge);
    const ctl = new AbortController();
    let why = 'closed';
    let watcher = null;
    const handle = { abort(reason) { why = reason || 'stopped'; ctl.abort(); } };
    let res;
    try {
      res = await fetch(root + '/events', { cache: 'no-store', signal: ctl.signal, headers: { Authorization: 'Bearer ' + bearer } });
    } catch (_) {
      return gen === generation ? 'no-helper' : 'stopped';
    }
    if (!res.ok || !res.body || gen !== generation) {
      ctl.abort();                                    // do not leave a refused response's body open
      if (gen !== generation) return 'stopped';
      if (res.status === 401) return 'retry';         // a challenge that expired or was spent: try again
      return 'no-helper';
    }

    const session = { root, bearer, alive: true, declineAll: false };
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
          if (block.length > MAX_EVENT) { handle.abort('retry'); break; }
          const ev = parseBlock(block);
          if (!ev) continue;
          if (ev.event === 'replaced') { handle.abort('replaced'); break; }
          if (ev.event === 'cancel') { cancelRequest(ev.data && ev.data.id); continue; }
          if (ev.event === 'message') enqueue(ev.data, session);
        }
        if (buffer.length > MAX_EVENT) handle.abort('retry');
      }
    } catch (_) { /* aborted, or the connection dropped */ }
    finally {
      clearInterval(watcher);
      session.alive = false;                          // the token dies with the stream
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
    let delay = TIMING.backoffFirstMs;
    if (settle) {
      setStatus('connecting');
      await sleep(TIMING.settleMs, gen);
    }
    while (gen === generation) {
      if (global.DB && global.DB.isReadOnly) { setStatus('read-only'); await sleep(2000, gen); continue; }
      if (!code()) { setStatus('wrong-code'); await sleep(TIMING.backoffMaxMs, gen); continue; }
      // Without Web Crypto the helper cannot be checked, and nothing weaker is offered.
      if (!hasCrypto()) { setStatus('needs-web-address'); return; }
      if (status === 'off' || status === 'read-only') setStatus('connecting');
      const outcome = await connectOnce(gen);
      if (gen !== generation) return;
      let wait = delay;
      if (outcome === 'closed') { delay = TIMING.backoffFirstMs; wait = delay; setStatus('connecting'); }
      else if (outcome === 'replaced') { setStatus('replaced'); wait = TIMING.replacedRetryMs; }   // slow, never "never"
      else if (outcome === 'retry') setStatus('connecting');
      else setStatus(outcome);
      await sleep(wait, gen);
      if (outcome !== 'closed' && outcome !== 'replaced') delay = Math.min(delay * 2, TIMING.backoffMaxMs);
    }
  }

  /* ---------------- Public controls ---------------- */

  // Connect, if the person has turned the connection on. Safe to call at any time. `atBoot` is for
  // the app opening: it gives the multi-tab guard a moment to say whether this tab may write.
  function start(opts) {
    stop();
    if (!enabled()) { setStatus(suspended() ? 'suspended' : 'off'); return; }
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

  // Switching on does nothing while the connection is suspended: only clearSuspension() (which the
  // app calls once Admin Mode has been checked) lifts that. Returns whether the setting was applied.
  function setEnabled(on) {
    if (on && suspended()) { start(); return false; }
    UI().storage.setItem(KEY_ON, on ? '1' : '0');
    start();
    return true;
  }

  // A person with Admin Mode has said the connection may come back: the mark and the count go.
  function clearSuspension() {
    UI().storage.setItem(KEY_SUSPENDED, '0');
    UI().storage.setItem(KEY_FLAGGED, '0');
  }

  function saveSettings({ port: p, code: c }) {
    if (p !== undefined) UI().storage.setItem(KEY_PORT, String(p));
    if (c !== undefined) UI().storage.setItem(KEY_CODE, String(c));
    if (enabled()) start();
  }

  /* ---------------- Handling one request ---------------- */

  // The name a refusal carries: a command's own name, never text the caller made up (nothing it sent is written back to it).
  const commandLabel = (name) => (typeof name === 'string' && global.Commands && global.Commands.has(name) ? name : 'unknown');
  const declined = (name) => ({ ok: false, command: commandLabel(name), errors: [{ code: 'declined', message: 'The person did not allow this change.' }] });
  const failure = (name, code, message) => ({ ok: false, command: commandLabel(name), errors: [{ code, message }] });

  // Calls arrive from the helper one at a time, but this side does not rely on that: it queues, lets
  // only a few wait, and answers the rest at once with a refusal.
  function enqueue(call, session) {
    if (!call || typeof call.id !== 'string') return;
    if (queued > MAX_WAITING) {     // the one being handled, plus MAX_WAITING behind it
      postResult(session, call.id, failure(commandLabel(call.name), 'busy', 'Too many requests are already waiting for the person to answer. Wait for them to finish, then try again.'));
      return;
    }
    queued += 1;
    paintWaiting();
    chain = chain.then(async () => {
      try { await handleCall(call, session); } finally { queued -= 1; paintWaiting(); }
    }).catch((e) => console.error('Assistant request failed', e));
  }

  function newActive(id, session) {
    return { id, session, cancelled: false, withdrawn: false, changed: false, closers: new Set(), timer: null };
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

  // Sends an answer on the stream's own session. Resolves true when the helper took it. A refusal or a
  // lost connection is tried again a few times, a moment apart (the helper may be busy, or the network
  // may blip); 401 (the stream is gone) and 409 (the helper no longer waits for this call) are final,
  // because trying again cannot change them. Once that stream has closed there is nobody to tell.
  async function postResult(session, id, result) {
    const waits = TIMING.resultRetryMs;
    for (let attempt = 0; ; attempt++) {
      if (!session || !session.alive) return false;
      let final = false;
      try {
        const res = await fetch(session.root + '/result', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + session.bearer, 'Content-Type': 'application/json' },
          body: JSON.stringify({ id, result })
        });
        if (res.ok) return true;
        final = res.status === 401 || res.status === 409;
        try { await res.body.cancel(); } catch (_) { /* nothing to cancel */ }
      } catch (e) {
        console.error('Could not send the answer to the helper', e);
      }
      if (final || attempt >= waits.length) return false;
      await new Promise((resolve) => setTimeout(resolve, waits[attempt]));
    }
  }

  async function handleCall(call, session) {
    if (!call || typeof call.id !== 'string' || typeof call.name !== 'string') return;
    if (!session.alive) return;                       // its stream is gone: nobody is waiting
    if (session.declineAll) { await postResult(session, call.id, declined(call.name)); return; }
    const state = newActive(call.id, session);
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
    if (state.withdrawn && !state.changed) return;
    const told = await postResult(session, call.id, result);
    // The one answer that must not be lost quietly: a change was made and the assistant was not told.
    if (!told && state.changed) {
      UI().toast('The change was made, but the assistant could not be told. Check Recent Assistant Changes in Settings.', 'error', 9000);
    }
  }

  // "Deny and Turn Off": everything already queued is answered declined, then the connection goes off.
  function denyAndTurnOff(session) {
    if (session) session.declineAll = true;
    chain = chain.then(() => {
      setEnabled(false);
      UI().toast('Assistant connection turned off');
      if (global.App && typeof global.App.refresh === 'function') global.App.refresh();
    }).catch((e) => console.error(e));
  }

  async function execute(state, name, rawInput, dryRun) {
    const Commands = global.Commands;
    if (!Commands) return failure(name, 'internal-error', 'The command layer is not loaded.');
    const index = new Map(Commands.list().map((c) => [c.name, c]));
    const def = index.get(name);
    const input = rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) ? rawInput : {};
    // A name that is no command is answered by the command layer, with its fixed sentence (it quotes nothing).
    if (!def) return Commands.runExternal(name, input, {}, trustedNow());
    // What runExternal returns is already minimised for the assistant, and is the only thing posted. The
    // person's own reading of a result (a question that quotes an email) is Commands.forPerson(result):
    // used for the dialog and the toast below, and never handed to postResult.

    if (def.readOnly) return Commands.runExternal(name, input, {}, trustedNow());
    if (dryRun) {
      const looked = await Commands.runExternal(name, input, { dryRun: true }, trustedNow());
      return countHidden(state, looked, name, input) ? suspend(state, name) : looked;
    }

    // A change. First what it WOULD do; a refusal or a question for the assistant needs no yes. (A change that needs Admin
    // Mode is refused here, with no dialog, unless the person has allowed admin requests and Admin Mode is on: ruling A2.)
    const first = await Commands.runExternal(name, input, { dryRun: true }, trustedNow());
    if (countHidden(state, first, name, input)) return suspend(state, name);
    if (!first.ok) return first;

    state.timer = setTimeout(cancelActive, TIMING.askTimeoutMs);
    const dryRunNow = () => Commands.runExternal(name, input, { dryRun: true }, trustedNow());

    // What the person is shown must be what is true when they read it, and what is true when they
    // press Allow. So the dry run that fills the dialog is made at the moment the dialog opens (the
    // person may have been busy in a dialog of their own while the records moved), and after Allow it
    // is made once more: if anything the dialog showed would now read differently, nothing is run;
    // the dialog opens again with the new content and a line saying so.
    let notice = '';
    for (;;) {
      if (!(await untilDialogMayOpen(state))) return declined(name);
      const dry = await dryRunNow();
      // The request cannot be carried out any more. After a reopen ("changed while you were deciding") the person had pressed Allow, so they
      // are told, as for any refusal after Allow, that nothing was changed.
      if (!dry.ok) return notice ? notifyIfAdminLost(dry) : dry;
      const mine = Commands.forPerson(dry);                     // what the person reads, contact details and all
      const wouldAsk = Array.isArray(mine.wouldAsk) ? mine.wouldAsk : [];
      const danger = dialogIsDanger(def, mine, wouldAsk);
      const shown = approvalHtml(def, input, mine, wouldAsk, danger, '');
      const yes = await askPerson(state, notice ? approvalHtml(def, input, mine, wouldAsk, danger, notice) : shown);
      if (state.withdrawn) return declined(name);
      if (!yes || state.cancelled) return declined(name);

      // Allow was pressed: Admin Mode and the setting are read again, right now (ruling A2). If either was switched off while the
      // dialog was open, a change that needs Admin Mode is refused by the command layer itself (admin-required) and nothing is run.
      const fresh = await dryRunNow();
      if (!fresh.ok) return notifyIfAdminLost(fresh);
      const freshMine = Commands.forPerson(fresh);
      const freshAsk = Array.isArray(freshMine.wouldAsk) ? freshMine.wouldAsk : [];
      const freshDanger = dialogIsDanger(def, freshMine, freshAsk);
      if (approvalHtml(def, input, freshMine, freshAsk, freshDanger, '') !== shown) { notice = CHANGED_NOTICE; continue; }

      // The yes covers exactly the questions the dialog showed, each once. Anything else the real run
      // asks (the records changed while the person was deciding) is put to them in its own dialog.
      const remaining = wouldAsk.map(questionKey);
      const approve = async (confirm) => {
        const at = remaining.indexOf(questionKey(confirm));
        if (at >= 0) { remaining.splice(at, 1); return true; }
        return askConfirmation(state, confirm);
      };
      // `flagRecorded`: a request that carried hidden characters already has its flag (countHidden).
      const result = await Commands.runExternal(name, input, {}, Object.assign(trustedNow(), { approve, flagRecorded: state.counted === true ? state.flag : false }));
      if (result.ok) {
        state.changed = true;
        UI().toast('Assistant: ' + (Commands.forPerson(result).message || def.title));
        if (global.App && typeof global.App.refresh === 'function') global.App.refresh();
      } else {
        notifyIfAdminLost(result);
      }
      return result;
    }
  }

  // The dialog is a danger dialog (the red button is Deny) for a removal, for a question that is itself dangerous, and for every
  // change that needs Admin Mode (ruling A2: those are the changes the facility's side makes).
  const dialogIsDanger = (def, mine, wouldAsk) => !!def.destructive || mine.needsAdmin === true || wouldAsk.some((q) => q && q.danger);

  // Admin Mode (or the setting) went off between the dialog and Allow: nothing was run. The assistant is told admin-required, in
  // its fixed sentence; the person is told here, in words.
  const isAdminLost = (res) => !!res && res.ok === false && Array.isArray(res.errors) && res.errors.some((e) => e && e.code === 'admin-required');
  const isDeclined = (res) => !!res && res.ok === false && Array.isArray(res.errors) && res.errors.some((e) => e && e.code === 'declined');
  const NO_LONGER_CARRIED_OUT = 'Nothing was changed: the request can no longer be carried out as shown.';
  // Not ok after the person pressed Allow (the fresh dry run, or the real run): the dialog is gone, so the person is told in a sentence why
  // nothing happened. Admin Mode off has its own words; the person's own No to a further question needs none; anything else (the slot
  // was taken, a question became a choice) gets the general one. The assistant gets the command's own answer in every case.
  function notifyIfAdminLost(res) {
    if (isAdminLost(res)) {
      UI().toast('Nothing was changed: the assistant\u2019s request needs Admin Mode, and Admin Mode or admin requests were switched off before you pressed Allow.', 'error', 7000);
    } else if (res && res.ok === false && !isDeclined(res)) {
      UI().toast(NO_LONGER_CARRIED_OUT, 'error', 7000);
    }
    return res;
  }

  const CHANGED_NOTICE = 'This request changed while you were deciding.';

  /* ---------------- Hidden characters: counting and suspending ---------------- */

  // Counts this request once, the first time a result says it carried hidden characters (every run
  // of the same request says the same). True when that was the request that reaches the limit.
  // Every request that is counted gets its flag, whatever becomes of it: before the person has said
  // Allow the bridge only dry-runs, and a request that is denied, refused or is the third strike
  // would otherwise leave no row. The command layer writes it (the bridge writes no record itself).
  function countHidden(state, res, name, input) {
    if (state.counted || !res || !res.hiddenCharacters) return false;
    state.counted = true;
    state.flag = {};      // filled in with the row's id, so the real run can complete the row
    global.Commands.recordExternalFlag(name, res.hiddenCharacters, input, state.flag);
    const n = flaggedCount() + 1;
    UI().storage.setItem(KEY_FLAGGED, String(n));
    return n >= FLAG_LIMIT;
  }

  // The limit was reached: this request and everything queued behind it is declined, then the
  // connection is turned off and marked suspended (the same way "Deny and Turn Off" ends).
  function suspend(state, name) {
    UI().storage.setItem(KEY_SUSPENDED, '1');
    if (state.session) state.session.declineAll = true;
    chain = chain.then(() => {
      setEnabled(false);
      UI().toast('Assistant connection turned off: it sent hidden characters three times', 'error');
      if (global.App && typeof global.App.refresh === 'function') global.App.refresh();
    }).catch((e) => console.error(e));
    return failure(name, 'suspended', 'Not done: this request contained hidden characters, and the assistant has now sent them three times. The connection was turned off, and only a person with Admin Mode can turn it back on.');
  }

  // The same identity the command layer binds a yes to: code, title and message together.
  const questionKey = (c) => [c.code, c.title, c.message].join('\u0000');

  /* ---------------- Showing a value, whole ---------------- */

  // A value is shown in full or not at all: nothing is clipped. What is changed is only what could
  // hide text from the person — direction controls are replaced by a visible marker (they can make
  // later text read as earlier), and a long run of blank space is collapsed to a marker that says
  // how long it was (it could push the rest out of sight). The box that holds a value scrolls.
  const BIDI_NAMES = {
    '‪': 'LRE', '‫': 'RLE', '‬': 'PDF', '‭': 'LRO', '‮': 'RLO',
    '⁦': 'LRI', '⁧': 'RLI', '⁨': 'FSI', '⁩': 'PDI',
    '‎': 'LRM', '‏': 'RLM', '؜': 'ALM'
  };
  // Every character that is not drawn but is there: private-use characters (\p{Co}), format controls (\p{Cf}: zero-width spaces and
  // joiners, the soft hyphen, tag characters, invisible operators, ...), whatever Unicode marks as
  // ignorable in display (variation selectors, the combining grapheme joiner, the Hangul fillers,
  // U+3164, the Mongolian vowel separator, ...), and the control characters other than tab and line
  // breaks (and the two Unicode line separators). Each is replaced by [U+XXXX], or by its short name
  // for the direction controls.
  const HIDDEN_RE = /(?![\t\n\r])[\p{Cf}\p{Default_Ignorable_Code_Point}\p{Cc}\p{Co}\u2028\u2029]/gu;
  const LONG_TEXT = 100;

  const marker = (ch) => (BIDI_NAMES[ch]
    ? '[' + BIDI_NAMES[ch] + ']'
    : '[U+' + ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0') + ']');

  function visible(value) {
    return String(value)
      .replace(HIDDEN_RE, marker)
      .replace(/[^\S\r\n]{8,}/g, (run) => '[' + run.length + ' spaces]')
      .replace(/(?:\r?\n[^\S\r\n]*){4,}/g, (run) => '\n[' + (run.split('\n').length - 1) + ' line breaks]\n');
  }

  /* ---------------- Names for the ids a request carries ---------------- */

  // Cheap name lookups, so the person reads a name and not a number.
  const LOOKUPS = new Map([
    ['people', 'SELECT name FROM people WHERE id=?'],
    ['instruments', 'SELECT name FROM instruments WHERE id=?'],
    ['projects', "SELECT title || ' (' || code || ')' AS name FROM projects WHERE id=?"],
    ['grants', 'SELECT name FROM grants WHERE id=?'],
    ['milestones', 'SELECT name FROM milestones WHERE id=?'],
    ['meetings', "SELECT COALESCE(NULLIF(title, ''), '(untitled)') || COALESCE(', ' || NULLIF(date, ''), '') AS name FROM meetings WHERE id=?"],
    ['pricing_tiers', 'SELECT name FROM pricing_tiers WHERE id=?'],
    ['training', "SELECT COALESCE(p.name, 'someone') || ' on ' || COALESCE(i.name, 'an instrument') AS name FROM person_instrument_training t LEFT JOIN people p ON p.id = t.person_id LEFT JOIN instruments i ON i.id = t.instrument_id WHERE t.id=?"],
    ['service_entries', "SELECT COALESCE(NULLIF(description, ''), '(no description)') || COALESCE(', ' || NULLIF(date, ''), '') AS name FROM service_entries WHERE id=?"],
    ['project_outputs', "SELECT COALESCE(NULLIF(title, ''), '(untitled)') || ' (' || type || ')' AS name FROM project_outputs WHERE id=?"],
    ['kv', 'SELECT key AS name FROM kv WHERE id=?'],
    ['files', 'SELECT name FROM files WHERE id=?']
  ]);
  const KIND_BY_KEY = new Map([
    ['personId', 'people'], ['piId', 'people'], ['staffId', 'people'], ['trainerId', 'people'],
    ['attendeeIds', 'people'], ['staffIds', 'people'], ['userIds', 'people'], ['supervisorIds', 'people'], ['ownerIds', 'people'],
    ['instrumentId', 'instruments'], ['instrumentIds', 'instruments'],
    ['projectId', 'projects'], ['grantId', 'grants'], ['tierId', 'pricing_tiers'], ['fileId', 'files']
  ]);
  // What a bare `id` means depends on the command, and inside a booking's two line lists on the list.
  const KIND_BY_DOMAIN = new Map([
    ['people', 'people'], ['instruments', 'instruments'], ['projects', 'projects'],
    ['grants', 'grants'], ['milestones', 'milestones'], ['bookings', 'meetings'],
    ['training', 'training'], ['serviceEntries', 'service_entries'], ['outputs', 'project_outputs'], ['customFields', 'kv']
  ]);
  const KIND_BY_LIST = new Map([['instruments', 'instruments'], ['staff', 'people']]);
  // What a list of these is called, for "40 people".
  const NOUN_BY_KIND = new Map([
    ['people', ['person', 'people']], ['instruments', ['instrument', 'instruments']], ['projects', ['project', 'projects']],
    ['grants', ['grant', 'grants']], ['milestones', ['milestone', 'milestones']]
  ]);
  const NOUN_BY_KEY = new Map([['tags', ['tag', 'tags']], ['flags', ['flag', 'flags']], ['staff', ['staff member', 'staff members']], ['tierRates', ['tier rate', 'tier rates']]]);

  function nameOf(kind, id) {
    if (!kind || !Number.isInteger(id)) return String(id);
    const sql = LOOKUPS.get(kind);
    let row = null;
    try { row = global.DB.row(sql, [id]); } catch (_) { /* a lookup that fails just shows the number */ }
    return row && row.name ? visible(row.name) + ' (#' + id + ')' : '#' + id + ' (not on record)';
  }

  // One value as plain text (escaped by whoever renders it).
  function show(value, kind, listKind) {
    if (value === null || value === undefined) return '(none)';
    if (typeof value === 'boolean') return value ? 'Yes' : 'No';
    if (typeof value === 'number') return nameOf(kind, value);
    if (typeof value === 'string') return value === '' ? '(blank)' : visible(value);
    if (Array.isArray(value)) {
      if (!value.length) return '(none)';
      return value.map((v) => (v && typeof v === 'object' ? '{ ' + show(v, kind, listKind) + ' }' : show(v, kind, listKind))).join(', ');
    }
    if (typeof value === 'object') {
      return Object.keys(value).map((k) => {
        const kk = k === 'id' ? listKind : KIND_BY_KEY.get(k);
        return visible(k) + ': ' + show(value[k], kk, null);
      }).join(', ');
    }
    return visible(String(value));
  }

  function noun(key, kind, count) {
    const pair = NOUN_BY_KEY.get(key) || NOUN_BY_KIND.get(kind) || ['item', 'items'];
    return count + ' ' + (count === 1 ? pair[0] : pair[1]);
  }

  // A value for the dialog: { text, meta }. Text is everything, a list one entry per line; meta is
  // what the person should know about its size ("40 people", "3000 characters").
  function view(value, key, kind, listKind) {
    if (Array.isArray(value)) {
      const entries = value.map((v) => show(v, kind, listKind));
      let meta = noun(key, kind, value.length);
      // A list whose entries hide something says how much text is in them.
      const strings = value.filter((v) => typeof v === 'string');
      if (strings.some((v) => visible(v) !== v)) meta += ', ' + strings.reduce((n, v) => n + v.length, 0) + ' characters in all';
      return { text: entries.length ? entries.join('\n') : '(none)', meta };
    }
    const text = show(value, kind, listKind);
    // The length is stated for a long value, and for any value whose shown text is not its own: it
    // holds a marked character or a collapsed run, so the person can tell that something is hidden.
    const length = typeof value === 'string' && value !== '' && (value.length > LONG_TEXT || text !== value);
    return { text, meta: length ? value.length + ' characters' : '' };
  }

  /* ---------------- What is stored now, for an edit ---------------- */

  // For a command that changes one record (it sends the record's `id`), each sent field is set beside
  // what is stored now. The tables and columns are this fixed list, never anything from a request;
  // a field with no entry here is shown as "Current value not shown". Reading is all this does.
  const col = (name, type, kind) => ({ col: name, type: type || 'text', kind: kind || null });
  const idList = (sql, kind) => ({ sql, kind });
  // A list whose entries are lines (an id and an amount or a time window): `line` turns a stored row into the shape a request sends.
  const lineList = (sql, kind, line) => ({ sql, kind, line });
  const EDITS = {
    bookings: {
      table: 'meetings',
      cols: {
        title: col('title'), date: col('date'), start: col('start_time'), end: col('end_time'),
        projectId: col('project_id', 'id', 'projects'), grantId: col('grant_id', 'id', 'grants'),
        groupOrg: col('group_org'), category: col('category'), note: col('note'), actions: col('actions'),
        tags: col('tags', 'csv'), manualDiscountPct: col('discount_pct', 'num'),
        // "apply" or "revoke" is not a number: what is stored beside it is the percent this booking was saved with.
        groupDiscount: col('group_discount_pct', 'groupPct')
      },
      lists: {
        attendeeIds: idList('SELECT person_id AS id FROM meeting_people WHERE meeting_id = ?', 'people'),
        // The lines carry money (an amount per unit, a staff member's billed window), so the stored ones are shown whole.
        instruments: lineList('SELECT instrument_id AS id, amount FROM meeting_instruments WHERE meeting_id = ? ORDER BY rowid', 'instruments', (r) => ({ id: r.id, amount: Number(r.amount) || 0 })),
        staff: lineList('SELECT person_id AS id, start_time AS start, end_time AS end FROM meeting_staff WHERE meeting_id = ? ORDER BY rowid', 'people',
          (r) => ({ id: r.id, start: r.start ? r.start : null, end: r.end ? r.end : null }))
      }
    },
    projects: {
      table: 'projects',
      cols: {
        title: col('title'), status: col('status'), priority: col('priority'), grantId: col('grant_id', 'id', 'grants'),
        modality: col('modality'), funding: col('funding'), sample: col('sample'), flags: col('flags', 'csv'),
        startDate: col('start_date'), endDate: col('end_date'), tags: col('tags', 'csv'), notes: col('notes'),
        code: col('code'), piId: col('pi_id', 'id', 'people')
      },
      lists: {}
    },
    people: {
      table: 'people',
      cols: {
        name: col('name'), type: col('type'), organization: col('organization'), department: col('department'),
        email: col('email'), mobile: col('mobile'), workId: col('work_id'), orcid: col('orcid'), otherId: col('other_id'), campus: col('campus'), note: col('note'),
        isStaff: col('is_staff', 'bool'), rate: col('rate', 'num')
      },
      lists: {}
    },
    instruments: {
      table: 'instruments',
      cols: {
        name: col('name'), kind: col('kind'), status: col('status'), location: col('location'), note: col('note'),
        cost: col('cost', 'num'), costUnit: col('cost_unit'), minDurationMins: col('min_duration_mins', 'num'),
        maxDurationMins: col('max_duration_mins', 'num'), minGapMins: col('min_gap_mins', 'num'), minNoticeHours: col('min_notice_hours', 'num')
      },
      lists: { supervisorIds: idList('SELECT person_id AS id FROM instrument_staff WHERE instrument_id = ?', 'people') },
      // Per-tier price overrides live in their own table and are compared tier by tier (see tierRatesRow).
      special: { tierRates: (id, value, row) => tierRatesRow(id, value, row) }
    },
    grants: {
      table: 'grants',
      cols: { name: col('name'), number: col('number'), note: col('note') },
      lists: { userIds: idList('SELECT person_id AS id FROM grant_users WHERE grant_id = ?', 'people') }
    },
    milestones: {
      table: 'milestones',
      cols: { name: col('name'), dueDate: col('due_date'), status: col('status'), note: col('note') },
      lists: {
        ownerIds: idList('SELECT person_id AS id FROM milestone_owners WHERE milestone_id = ?', 'people'),
        instrumentIds: idList('SELECT instrument_id AS id FROM milestone_instruments WHERE milestone_id = ?', 'instruments')
      }
    },
    serviceEntries: {
      table: 'service_entries',
      cols: {
        description: col('description'), date: col('date'), staffId: col('person_id', 'id', 'people'),
        projectId: col('project_id', 'id', 'projects'), grantId: col('grant_id', 'id', 'grants'),
        instrumentId: col('instrument_id', 'id', 'instruments'), qty: col('qty', 'num'), unit: col('unit'), rate: col('rate', 'num')
      },
      lists: {}
    },
    training: {
      table: 'person_instrument_training',
      cols: {
        instrumentId: col('instrument_id', 'id', 'instruments'), level: col('level'), trainedOn: col('trained_on'),
        trainerId: col('trainer_id', 'id', 'people'), expiresOn: col('expires_on'), note: col('note')
      },
      lists: {}
    },
    outputs: {
      table: 'project_outputs',
      cols: {
        type: col('type'), title: col('title'), reference: col('reference'), doi: col('doi'), url: col('url'),
        authors: col('authors'), acknowledgesFacility: col('acknowledges_facility', 'bool'), date: col('date'),
        note: col('note'), fileId: col('file_id', 'id', 'files')
      },
      lists: {}
    },
    customFields: {
      table: 'kv',
      cols: { key: col('key'), value: col('value') },
      lists: {}
    }
  };

  const splitCsv = (v) => (Array.isArray(v) ? v : String(v == null ? '' : v).split(','))
    .map((x) => String(x).trim()).filter(Boolean);
  const sameSet = (a, b) => a.length === b.length && a.every((x) => b.includes(x));

  function sameStored(sent, stored, spec) {
    if (spec.type === 'groupPct') return false;       // "apply" / "revoke" is an instruction: the stored percent is always shown beside it
    if (spec.type === 'csv') return sameSet(splitCsv(sent), splitCsv(stored));
    if (spec.type === 'bool') return !!sent === !!stored;
    const a = sent === null || sent === undefined ? '' : sent;
    const b = stored === null || stored === undefined ? '' : stored;
    if (spec.type === 'num' || spec.type === 'id') {
      if (a === '' || b === '') return a === b;
      return Number(a) === Number(b);
    }
    return String(a).trim() === String(b).trim();
  }

  function storedView(stored, spec, key) {
    if (spec.type === 'groupPct') return { text: (Number(stored) || 0) + ' percent group discount, as saved with this booking', meta: '' };
    if (spec.type === 'bool') return { text: stored ? 'Yes' : 'No', meta: '' };
    if (spec.type === 'csv') return view(splitCsv(stored), key, null, null);
    if (stored === null || stored === undefined || stored === '') return { text: '(none)', meta: '' };
    if (spec.type === 'id') return { text: nameOf(spec.kind, Number(stored)), meta: '' };
    return view(typeof stored === 'number' ? stored : String(stored), key, spec.kind, null);
  }

  const NOT_SHOWN = 'Current value not shown';

  // Per-tier price overrides of an instrument (`instruments.update` with `tierRates`). Each entry is set beside the override that is stored
  // for that tier now, by the tier's name; a rate of null is worded as what it does. Returns 'unchanged' when every entry is already so.
  const NO_OVERRIDE_WILL = 'No override (the instrument\u2019s normal cost applies)';
  function tierRatesRow(instrumentId, value, row) {
    let held = null;
    try { held = global.DB.rows('SELECT tier_id, cost FROM instrument_tier_rates WHERE instrument_id = ?', [instrumentId]); } catch (_) { held = null; }
    if (held === null) { row.nowNote = NOT_SHOWN; return null; }
    const stored = new Map(held.map((r) => [Number(r.tier_id), Number(r.cost) || 0]));
    const will = [];
    const was = [];
    let same = value.length > 0;
    value.forEach((t) => {
      if (!t || typeof t !== 'object') { same = false; will.push(show(t, null, null)); was.push(NOT_SHOWN); return; }
      const name = nameOf('pricing_tiers', t.tierId);
      const old = stored.has(Number(t.tierId)) ? stored.get(Number(t.tierId)) : null;
      will.push(name + ': ' + (t.rate === null || t.rate === undefined ? NO_OVERRIDE_WILL : show(Number(t.rate), null, null)));
      was.push(name + ': ' + (old === null ? 'No override' : show(old, null, null)));
      const sameRate = (t.rate === null || t.rate === undefined) ? old === null : old !== null && Number(t.rate) === old;
      if (!sameRate) same = false;
    });
    if (same) return 'unchanged';
    const meta = noun('tierRates', null, value.length);
    row.will = { text: will.join('\n'), meta };
    row.now = { text: was.join('\n'), meta: '' };
    return null;
  }

  // The rows of "What Was Asked": [{ key, will, now?, nowNote?, added?, removed? }] and the names of
  // the fields that are already as asked ("N unchanged fields").
  function describeInput(def, input, data) {
    const domain = String(def.name).split('.')[0];
    const spec = EDITS[domain];
    const isEdit = !!spec && /\.(update|setStatus)$/.test(def.name) && Number.isInteger(input.id);
    let stored = null;
    if (isEdit) {
      try { stored = global.DB.row('SELECT * FROM ' + spec.table + ' WHERE id = ?', [input.id]); } catch (_) { stored = null; }
    }
    const rows = [];
    const unchanged = [];
    let resolvedLab = null;    // the lab the command resolved when it is not spelled as typed (see below)
    Object.keys(input).forEach((key) => {
      const value = input[key];
      let kind = KIND_BY_KEY.get(key) || null;
      let listKind = null;
      if (key === 'id') kind = KIND_BY_DOMAIN.get(domain) || null;
      if (KIND_BY_LIST.has(key)) listKind = KIND_BY_LIST.get(key);
      const row = { key, will: view(value, key, kind, listKind) };
      // The lab and its group discount are what the COMMAND resolved (it matches a lab regardless of capitals, accents and spacing), read from
      // the dry run's own answer and never looked up here from the text that was typed. A lab typed differently from the one it resolved to
      // is shown with that lab; "apply" is an instruction, so the person reads what it comes to: the percent the command will write.
      const done = data && typeof data === 'object' ? data : null;
      if (domain === 'bookings' && key === 'groupOrg' && done && typeof value === 'string' && typeof done.groupOrg === 'string' && done.groupOrg !== '' && done.groupOrg !== value) {
        const typed = value;
        resolvedLab = done.groupOrg;
        row.will = { text: show(typed, null, null) + ' \u2192 ' + show(done.groupOrg, null, null), meta: row.will.meta };
      }
      if (domain === 'bookings' && key === 'groupDiscount' && value === 'apply' && done && typeof done.groupPct === 'number' && isFinite(done.groupPct)) {
        row.will = { text: 'apply the lab\u2019s ' + done.groupPct + ' percent group discount', meta: '' };
      }
      if (isEdit && stored && key !== 'id') {
        const list = spec.lists[key];
        const column = spec.cols[key];
        if (spec.special && spec.special[key] && Array.isArray(value)) {
          if (spec.special[key](input.id, value, row) === 'unchanged') { unchanged.push(key); return; }
        } else if (list && Array.isArray(value)) {
          let now = null;
          let nowLines = null;
          try {
            const found = global.DB.rows(list.sql, [input.id]);
            now = found.map((r) => r.id);
            if (list.line) nowLines = found.map(list.line);
          } catch (_) { now = null; }
          if (now === null) row.nowNote = NOT_SHOWN;
          else {
            const sent = value.map((v) => (v && typeof v === 'object' ? v.id : v));
            const added = sent.filter((id, i) => !now.includes(id) && sent.indexOf(id) === i);
            const removed = now.filter((id) => !sent.includes(id));
            row.added = added.map((id) => nameOf(list.kind, id));
            row.removed = removed.map((id) => nameOf(list.kind, id));
            if (nowLines && value.some((v) => v && typeof v === 'object')) {
              // Lines with an amount or a time window: what is stored is shown whole, beside what would be, so a change of money reads as one.
              row.now = view(nowLines, key, null, list.kind);
            } else if (!added.length && !removed.length) {
              unchanged.push(key);
              return;
            }
          }
        } else if (column) {
          if (sameStored(key === 'groupOrg' && resolvedLab !== null ? resolvedLab : value, stored[column.col], column)) { unchanged.push(key); return; }
          row.now = storedView(stored[column.col], column, key);
        } else {
          row.nowNote = NOT_SHOWN;
        }
      }
      rows.push(row);
    });
    return { rows, unchanged, isEdit };
  }

  // The totals a dry run reports. For an edit of a booking the stored total is set beside the new one
  // (Will Be / Now), so a change of price is read as a change.
  function totalRows(def, input, data) {
    if (!data || typeof data !== 'object') return [];
    const rows = [];
    const money = (v) => (typeof v === 'number' && isFinite(v) ? UI().fmtMoney(v) : null);
    let stored = null;
    if (def.name === 'bookings.update' && Number.isInteger(input.id)) {
      try { stored = global.DB.row('SELECT subtotal, total_before_tax, total_cost FROM meetings WHERE id = ?', [input.id]); } catch (_) { stored = null; }
    } else if (def.name === 'serviceEntries.update' && Number.isInteger(input.id)) {
      // A service entry's saved total is set beside the one its quantity and rate now give.
      try { stored = global.DB.row('SELECT total_cost FROM service_entries WHERE id = ?', [input.id]); } catch (_) { stored = null; }
    }
    [['subtotal', 'Subtotal', 'subtotal'], ['totalBeforeTax', 'Total Before Tax', 'total_before_tax'], ['total', 'Total', 'total_cost']].forEach(([k, label, column]) => {
      const m = money(data[k]);
      if (m === null) return;
      const row = { key: label, will: { text: m, meta: '' } };
      if (stored && column in stored) {
        const was = money(Number(stored[column]));
        row.now = { text: was === null ? '(none)' : was, meta: '' };
      }
      rows.push(row);
    });
    if (Array.isArray(data.dates) && data.dates.length > 1) rows.push({ key: 'Bookings Created', will: { text: String(data.dates.length), meta: '' } });
    return rows;
  }

  // What a removal belongs to. A request that removes or cancels something names the record (the id
  // row does that) and what it sits inside, so the person is not asked to approve a number. The SQL
  // is this fixed list, never anything from a request; only the id is bound.
  const ABOUT = {
    'bookings.cancel': [['Belongs to Project', "SELECT COALESCE(p.title || ' (' || p.code || ')', '(no project)') AS v FROM meetings m LEFT JOIN projects p ON p.id = m.project_id WHERE m.id = ?"]],
    'customFields.delete': [
      ['Field Value', "SELECT COALESCE(NULLIF(value, ''), '(blank)') AS v FROM kv WHERE id = ?"],
      ['Belongs to Project', "SELECT COALESCE(p.title || ' (' || p.code || ')', '(no project)') AS v FROM kv k LEFT JOIN projects p ON p.id = k.project_id WHERE k.id = ?"]
    ],
    'milestones.delete': [['Belongs to Project', "SELECT COALESCE(p.title || ' (' || p.code || ')', '(no project)') AS v FROM milestones ms LEFT JOIN projects p ON p.id = ms.project_id WHERE ms.id = ?"]],
    'outputs.delete': [['Belongs to Project', "SELECT COALESCE(p.title || ' (' || p.code || ')', '(no project)') AS v FROM project_outputs o LEFT JOIN projects p ON p.id = o.project_id WHERE o.id = ?"]],
    'serviceEntries.cancel': [
      ['Belongs to Project', "SELECT COALESCE(p.title || ' (' || p.code || ')', '(no project)') AS v FROM service_entries e LEFT JOIN projects p ON p.id = e.project_id WHERE e.id = ?"],
      ['Staff Member', "SELECT COALESCE(pe.name, '(none)') AS v FROM service_entries e LEFT JOIN people pe ON pe.id = e.person_id WHERE e.id = ?"]
    ],
    'training.delete': [['Belongs to Person', "SELECT COALESCE(pe.name, '(none)') AS v FROM person_instrument_training t LEFT JOIN people pe ON pe.id = t.person_id WHERE t.id = ?"]]
  };

  // A reinstated booking or service entry takes its charge back into Project Costs unless the charge was kept when it was cancelled:
  // the dialog says which, with the stored total, in words. Reads the stored row only (the table names are this fixed list).
  const CHARGE_TABLE = { 'bookings.reinstate': 'meetings', 'serviceEntries.reinstate': 'service_entries' };
  function chargeRows(def, input) {
    const table = CHARGE_TABLE[def.name];
    if (!table || !Number.isInteger(input.id)) return [];
    let row = null;
    try { row = global.DB.row('SELECT total_cost, is_cancelled, billing_retained FROM ' + table + ' WHERE id = ?', [input.id]); } catch (_) { row = null; }
    const total = row ? Number(row.total_cost) : NaN;
    if (!row || !row.is_cancelled || !isFinite(total) || total <= 0) return [];
    const money = UI().fmtMoney(total);
    const text = row.billing_retained
      ? 'Its charge of ' + money + ' was kept and stays.'
      : 'This charge of ' + money + ' will count toward Project Costs again.';
    return [{ key: 'Charge', will: { text, meta: '' } }];
  }

  function aboutRows(def, input) {
    const list = ABOUT[def.name];
    if (!Number.isInteger(input.id)) return [];
    const rows = chargeRows(def, input);
    if (!list) return rows;
    list.forEach(([key, sql]) => {
      let row = null;
      try { row = global.DB.row(sql, [input.id]); } catch (_) { row = null; }
      if (!row || row.v === null || row.v === undefined) return;
      const text = String(row.v);
      rows.push({ key, will: { text: visible(text), meta: text.length > LONG_TEXT || visible(text) !== text ? text.length + ' characters' : '' } });
    });
    return rows;
  }

  /* ---------------- The approval dialog ---------------- */

  const valueHtml = (v) => `<div class="ar-val" tabindex="0">${esc(v.text)}</div>${v.meta ? `<div class="ar-meta">${esc(v.meta)}</div>` : ''}`;
  const pairHtml = (tag, inner, cls) => `<div class="ar-pair"><span class="ar-tag${cls ? ' ' + cls : ''}">${esc(tag)}</span><div class="ar-pair-body">${inner}</div></div>`;

  function rowHtml(r) {
    const key = `<div class="ar-k">${esc(visible(r.key))}</div>`;
    const compared = r.now || r.nowNote || r.added || r.removed;
    if (!compared) return `<div class="ar-row">${key}<div class="ar-v">${valueHtml(r.will)}</div></div>`;
    const parts = [pairHtml('Will Be', valueHtml(r.will))];
    if (r.now) parts.push(pairHtml('Now', valueHtml(r.now)));
    if (r.added && r.added.length) parts.push(pairHtml('Added', valueHtml({ text: r.added.join('\n'), meta: '' })));
    if (r.removed && r.removed.length) parts.push(pairHtml('Removed', valueHtml({ text: r.removed.join('\n'), meta: '' }), 'removed'));
    if (r.nowNote) parts.push(pairHtml('Now', `<div class="ar-note">${esc(r.nowNote)}</div>`));
    return `<div class="ar-row">${key}<div class="ar-v">${parts.join('')}</div></div>`;
  }

  function approvalHtml(def, input, dry, wouldAsk, danger, notice) {
    const ic = global.UI.icon;
    const asked = describeInput(def, input, dry.data);
    const totals = totalRows(def, input, dry.data);
    const about = aboutRows(def, input);
    // A command that registers a person as a step of its own (a new project with a new PI) says so, in the person's copy only: the
    // result names the person in `data.person`, and the assistant's copy never holds that text.
    const np = dry.data && dry.data.person;
    const registered = np && typeof np === 'object' && typeof np.name === 'string' && np.name
      ? 'A new person is registered too: ' + visible(np.name) + (np.type ? ' (' + visible(np.type) + ')' : '') + '.'
      : '';
    const demo = global.IS_DEMO ? '<span class="badge warning ar-demo">Demo Sandbox</span>' : '';
    return `
      <div class="head"><span class="modal-title">${ic(danger ? 'alert' : 'sparkles')} Assistant Request</span>${demo}</div>
      <div class="body"><div class="stack">
        ${dry.needsAdmin === true ? '<div class="ar-admin" role="alert">This change needs Admin Mode.</div>' : ''}
        ${notice ? `<div class="ar-changed" role="alert">${esc(notice)}</div>` : ''}
        ${dry.hiddenCharacters ? '<div class="ar-hidden" role="alert">This request contains hidden characters. They will be stored as _.</div>' : ''}
        <div class="ar-command">${esc(visible(def.title))}${def.destructive ? ' <span class="badge danger">Removes or cancels something</span>' : ''}</div>
        <div>
          <div class="ar-heading">What Was Asked</div>
          ${asked.rows.length ? `<div class="ar-list">${asked.rows.map(rowHtml).join('')}</div>` : '<div class="faint small">Nothing else was specified.</div>'}
          ${asked.unchanged.length ? `<div class="faint small ar-unchanged">${asked.unchanged.length} unchanged field${asked.unchanged.length === 1 ? '' : 's'}: ${esc(asked.unchanged.map(visible).join(', '))}</div>` : ''}
        </div>
        <div>
          <div class="ar-heading">What Will Happen</div>
          <div class="ar-happen">${esc(visible(dry.message || def.title))}</div>
          ${registered ? `<div class="ar-happen" data-ar="registers">${esc(registered)}</div>` : ''}
          ${totals.length ? `<div class="ar-list">${totals.map(rowHtml).join('')}</div>` : ''}
        </div>
        ${about.length ? `
        <div>
          <div class="ar-heading">About This Record</div>
          <div class="ar-list">${about.map(rowHtml).join('')}</div>
        </div>` : ''}
        ${wouldAsk.length ? `
        <div>
          <div class="ar-heading">Allowing This Also Answers Yes To</div>
          ${wouldAsk.map((q) => `<div class="ar-question${q.danger ? ' danger' : ''}"><div class="ar-question-title">${esc(visible(q.title))}</div><div class="ar-question-text">${esc(visible(q.message))}</div></div>`).join('')}
        </div>` : ''}
        <div class="faint small">Requested by the assistant. Nothing changes unless you choose Allow.</div>
        <div class="small ar-waiting" id="ar-waiting" role="status"></div>
      </div></div>
      <div class="foot">
        <button class="btn btn-secondary" data-act="turn-off">Deny and Turn Off</button>
        <button class="btn ${danger ? 'btn-danger' : 'btn-secondary'}" data-act="no">Deny</button>
        <button class="btn ${danger ? 'btn-secondary' : 'btn-primary'}" data-act="yes">Allow</button>
      </div>`;
  }

  // "N more requests waiting", kept current while the dialog is open.
  function paintWaiting() {
    const el = document.getElementById('ar-waiting');
    if (!el) return;
    const behind = Math.max(0, queued - 1);
    el.textContent = behind > 0 ? behind + ' more request' + (behind === 1 ? '' : 's') + ' waiting' : '';
  }

  const BANNER_ID = 'ar-banner';
  function showBanner(text) {
    const el = document.createElement('div');
    el.id = BANNER_ID;
    el.className = 'ar-banner';
    el.setAttribute('role', 'status');
    el.textContent = text;
    document.body.appendChild(el);
    return el;
  }

  // Resolves true once `ready()` holds, false if the request is withdrawn first (a timeout, the
  // helper giving up, navigating away). While it waits, an optional notice stays on screen.
  function waitFor(state, ready, notice) {
    return new Promise((resolve) => {
      if (state.cancelled) { resolve(false); return; }
      if (ready()) { resolve(true); return; }
      let timer = null;
      let banner = null;
      const done = (answer) => {
        clearInterval(timer);
        if (banner) banner.remove();
        state.closers.delete(close);
        resolve(answer);
      };
      const close = () => done(false);
      state.closers.add(close);
      if (notice) banner = showBanner(notice);
      timer = setInterval(() => { if (ready()) done(true); }, 100);
    });
  }

  const coolDownOver = () => Date.now() >= denyUntil;
  // The guided tour counts as a dialog: it covers the screen and ignores clicks, so a request that
  // opened under it could be neither read nor answered.
  const tourRunning = () => !!document.querySelector('.tour-blocker, .tour-bubble');
  const noOtherDialog = () => !document.querySelector('.modal-dim') && !tourRunning();
  const WAITING_NOTICE = 'The assistant is waiting for your answer — close this dialog to see its request.';
  const TOUR_NOTICE = 'The assistant is waiting for your answer — finish or skip the tour to see its request.';

  // Waits until a dialog may open: the cool-down after a Deny is over and the person has no other
  // dialog open (the request would land on top of what they are doing). False when withdrawn.
  async function untilDialogMayOpen(state) {
    for (;;) {
      if (!(await waitFor(state, coolDownOver))) return false;
      if (!(await waitFor(state, noOtherDialog, tourRunning() ? TOUR_NOTICE : WAITING_NOTICE))) return false;
      if (coolDownOver() && noOtherDialog()) return !state.cancelled;
    }
  }

  // Resolves true only on Allow. Deny, Esc, a click outside, navigating away (every open dialog is
  // closed) and silence all resolve false, and each leaves nothing behind.
  // `html` is the dialog, already built from the dry run made when it was about to open.
  function askPerson(state, html) {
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
      // The person said no (or walked away): the next request waits a moment before it appears.
      const refuse = () => { denyUntil = Date.now() + TIMING.denyCooldownMs; settle(false); };
      state.closers.add(close);
      if (state.cancelled) { settle(false); return; }
      UI().openModal(html, (m, d) => {
        dim = d;
        const no = m.querySelector('[data-act="no"]');
        const yes = m.querySelector('[data-act="yes"]');
        const off = m.querySelector('[data-act="turn-off"]');
        const armedAt = Date.now() + TIMING.allowDelayMs;
        // Allow ignores the person for a moment after the dialog appears, so a click or key press
        // that was meant for what was on screen a moment ago cannot approve a change.
        if (TIMING.allowDelayMs > 0) {
          yes.disabled = true;
          setTimeout(() => { yes.disabled = false; }, TIMING.allowDelayMs);
        }
        no.onclick = () => { UI().closeDim(dim); refuse(); };
        off.onclick = () => { UI().closeDim(dim); denyAndTurnOff(state.session); settle(false); };
        yes.onclick = () => { if (Date.now() < armedAt) return; UI().closeDim(dim); settle(true); };
        m.addEventListener('keydown', (e) => {
          if (Date.now() < armedAt && (e.key === 'Enter' || e.key === ' ') && e.target === yes) e.preventDefault();
        }, true);
        paintWaiting();
        try { no.focus(); } catch (_) { /* focus is a courtesy */ }
      }, refuse);
    });
  }

  // A question the dialog did not show. Asked plainly, so the person always answers what is
  // actually being done.
  async function askConfirmation(state, confirm) {
    if (!(await untilDialogMayOpen(state))) return false;
    const answer = UI().confirmModal(esc(visible(confirm.title)), esc(visible(confirm.message)), {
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

  const api = {
    start, stop, setEnabled, saveSettings,
    status: () => status,
    enabled, port, code,
    contactsAllowed, setContactsAllowed, adminRequestsAllowed, setAdminRequestsAllowed, isSettingKey,
    suspended, clearSuspension, flaggedCount, flagLimit: FLAG_LIMIT,
    describe,
    onChange(fn) { listeners.push(fn); },
    get timing() { return Object.freeze(Object.assign({}, TIMING, { resultRetryMs: Object.freeze(TIMING.resultRetryMs.slice()) })); },
    DEFAULT_PORT
  };
  if (global.__CFT_TEST_HOOKS__ === true) api.setTiming = (patch) => { Object.assign(TIMING, patch); };
  global.Bridge = Object.freeze(api);
})(window);
