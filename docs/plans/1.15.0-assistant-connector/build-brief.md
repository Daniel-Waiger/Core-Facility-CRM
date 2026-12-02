# Build brief — the assistant connector (phases 2 and 3)

Read `plan.md` in this folder first, then `CLAUDE.md` — above all "The command layer", and in it
`Commands.run` versus `Commands.runExternal`. The connector adds NO rule and NO write of its own:
every call ends in `Commands.runExternal`. If something seems to need a rule here, it belongs in a
command; stop and report it.

## The three pieces

### 1. The helper — `connector/server.js` (plain Node 18+, NO dependencies, no package install)

Two faces in one process:

**MCP over stdio** (JSON-RPC 2.0, one JSON object per line on stdin/stdout; log only to stderr).
Implement `initialize` (answer with the client's requested `protocolVersion`, `capabilities:
{ tools: {} }`, `serverInfo`), `notifications/initialized`, `ping`, `tools/list`, `tools/call`;
an unknown method gets a JSON-RPC "method not found" error.

- Tools come from `connector/tools.json`, a snapshot of `Commands.list()` written by
  `connector/build-tools.js` (boots the command layer under Node the way
  `test/unit/helpers/commands.js` does). A unit test must fail when the snapshot differs from the
  live `Commands.list()`, so a new command cannot ship without its tool.
- MCP tool names allow only letters, digits, `_` and `-`: expose `bookings.create` as
  `bookings_create` and map back. Each tool: `name`, `title`, `description`, `inputSchema`,
  `annotations: { title, readOnlyHint, destructiveHint }`. For every tool that is not read-only,
  add an optional boolean `dryRun` to the advertised schema and one sentence to its description:
  "Set dryRun to true to see what this would do without changing anything." The helper strips
  `dryRun` out of the arguments and passes it separately; it never reaches the command's input.
- Add one tool of the helper's own, `connector_status` (read-only): whether a browser tab is
  connected, the port, and what the person must do if not.
- A `tools/call` result is `{ content: [{ type: 'text', text: <JSON of the command result> }],
  isError: <true when ok is false> }`. With no tab connected: `isError: true` and the sentence
  "Core Facility Tracker is not connected. Open it in your browser, go to Settings, and turn on
  Assistant Connection." A call waits at most 5 minutes for the person, then answers that the
  request was not approved in time. One call at a time reaches the tab; others queue.

**HTTP on 127.0.0.1 only** (default port 47821; `CFT_PORT` overrides), for the browser tab:

- `GET /hello` — no token; `{ app: 'core-facility-connector', version }`. For detection only.
- `GET /events?token=…` — Server-Sent Events; the helper sends each pending call as
  `{ id, name, input, dryRun }` (`name` is the COMMAND name, e.g. `bookings.create`). Sends a
  comment line every 20 s to keep the stream open. A second tab connecting replaces the first.
- `POST /result` — `{ id, result }`, `Authorization: Bearer <token>`.
- CORS: answer `OPTIONS`; echo the request's `Origin` in `Access-Control-Allow-Origin` only when a
  valid token is presented (preflights excepted); allow `authorization, content-type`.
- The pairing token: `CFT_PAIRING_CODE` if set (at least 8 characters), otherwise 24 random
  characters generated at first start and kept in a file under the user's home directory
  (`~/.core-facility-connector/pairing-code`, mode 600). Compare in constant time. Every request
  but `/hello` and `OPTIONS` without the right token gets 401 and nothing else. The helper never
  sends the token to the tab, and never puts it in a tool result; `connector_status` tells the
  person where to find it (the file path, or "the code you entered in the extension's settings").
- Bind to 127.0.0.1 explicitly (never 0.0.0.0). Refuse a request whose `Host` header is not
  `127.0.0.1:<port>` or `localhost:<port>` (DNS-rebinding defence). Cap request bodies at 2 MB.

### 2. The bridge — `js/bridge.js` (`window.Bridge`), loaded after the `commands-*.js` files and before `views.js`

- `Bridge.start()`, `Bridge.stop()`, `Bridge.status()` → `'off' | 'connecting' | 'connected' |
  'blocked' | 'wrong-code' | 'no-helper' | 'read-only'`. Settings live in `UI.storage`
  (`assistant-bridge` '1'/'0', `assistant-bridge-port`, `assistant-bridge-code`). Off by default.
  When on, it connects at boot and reconnects with backoff (2 s doubling to 30 s).
- It connects only from the tab that may write (`DB.isReadOnly` false). A read-only second tab
  shows status `read-only` and does not connect.
- For each call from the helper:
  - Unknown command → an error result. Never `eval`, never a property lookup on anything but
    `Commands`.
  - A read-only command (`Commands.list()` says so) → `Commands.runExternal(name, input, {}, {
    admin: false })`, result sent back. No dialog.
  - Any other command with `dryRun` → `runExternal(name, input, { dryRun: true }, { admin: false })`,
    result sent back. No dialog.
  - Any other command → the approval flow below.
- `trusted.admin` is ALWAYS `false`, whatever Admin Mode is in the tab (owner's decision).
- Calls are handled strictly one at a time.
- After a change is made, re-render the current screen (`App`'s refresh) so the person sees it.

**The approval flow** (owner's decision: every change needs the person's yes):

1. Dry run first: `runExternal(name, input, { dryRun: true }, { admin: false })`. If it is refused
   (`errors`) or needs a `choice`, send that back without asking the person — there is nothing to
   approve.
2. Otherwise open the approval dialog (`UI.openModal`), which shows, in this order: the dialog
   title "Assistant Request"; the command's title; what was asked, as a readable list of the input
   fields (field name → value; ids resolved to names where a cheap lookup exists — a person, an
   instrument, a project, a grant — and shown with the id; long text clipped to 300 characters with
   "…"; everything escaped); what will happen (the dry run's `message`, and its totals when `data`
   carries them); and every question the dry run reported in `wouldAsk`, each with its own title
   and message. Buttons: "Allow" and "Deny". When the command is `destructive` or any `wouldAsk`
   entry is `danger`, this is a danger dialog — CLAUDE.md: the red button is the safe one (Deny).
   Esc, a click outside, navigating away and a 5-minute silence all count as Deny.
3. On Allow, run for real: `runExternal(name, input, {}, { admin: false, approve })` where
   `approve(confirm)` returns `true` only if that exact question (code, title and message) was one
   the dialog showed; a question the dialog did NOT show (the record changed in between) opens a
   plain `UI.confirmModal` for it, so the person always answers what is actually being done.
4. Send the result back. On Deny send `{ ok: false, errors: [{ code: 'declined', message: 'The
   person did not allow this change.' }] }`.

Text from the assistant is untrusted: every string that reaches the page is escaped; nothing from
a call is ever used as HTML, as a selector, or as a `data-act`.

### 3. The Settings card and wiring — `js/views.js`, `js/app.js`

A card "Assistant Connection" on the Settings screen: an on/off control; the port; the pairing
code (a password-type input with a show/hide control); a status line in plain words for each
status, including for `blocked`: "Your browser blocked the connection. Allow this site to access
devices on your local network (the padlock icon in the address bar), then turn the connection on
again."; a "Recent Assistant Changes" list — the last 10 `change_log` rows with actor `ai` (when,
summary), or an empty state. Two sentences of help: what it is, and that every change the
assistant asks for must be allowed here first. UI text rules from CLAUDE.md. Not gated on Admin
Mode. New `data-act` values go through the dispatcher as usual.

`index.html` and `sw.js` get the new script (version string as it is today — no version bump;
`test/unit/versions.test.js` checks the folder against both). The demo sandbox may use the
connector too (it has its own data).

## Tests (all required; none may need a network or an install)

- `test/unit/connector-server.test.js` — spawn `node connector/server.js` on a free port with a
  fixed `CFT_PAIRING_CODE` and a temp home; speak MCP on its stdin: initialize, tools/list (names
  mapped, `dryRun` present only on write tools, annotations right), tools/call with no tab (the
  sentence above), then act as the tab over HTTP (SSE + POST) and complete a call; 401 without the
  token, with a wrong token, and for a bad `Host`; a second queued call waits for the first; the
  token never appears in any MCP result.
- `test/unit/connector-tools.test.js` — `connector/tools.json` equals the live `Commands.list()`.
- `test/browser/assistant-connector.spec.js` — start the helper, load the app on the demo dataset
  (served from localhost, so no browser permission is involved), turn the connection on through
  the Settings card, then drive MCP calls through the helper's stdin: a lookup returns data with no
  dialog; a create shows the approval dialog with the right contents (use a name containing `'`
  and `<b>`: escaped exactly once) and Allow creates the record with a `change_log` row whose
  actor is `ai`; Deny, Esc and navigating away each create nothing and answer `declined`; a
  delete shows a danger dialog with the red button on Deny; a `dryRun` call shows no dialog and
  writes nothing; an Admin Mode decision (a manual discount, waiving a charge) is refused
  `admin-required` even with Admin Mode ON in the tab; fields named `admin`, `confirmed`, `actor`
  or `now` in the arguments are refused as unknown; a wrong pairing code shows status
  `wrong-code`; with the helper stopped the status is `no-helper` and the app still works; two
  calls in a row are handled one at a time; the screen re-renders after an allowed change.
- Suites to keep green, under `TZ='Asia/Jerusalem'`, glob not directory:
  `node --test 'test/unit/*.test.js'` and `node --test 'test/browser/*.spec.js'`.

## Hard rules

- No git command that changes the working tree or history; the orchestrator commits.
- No version bump; no `CHANGELOG.md`, `README.md`, `docs/manual`, `docs/index.html` edits (a later
  task). You may add `connector/README.md` (how to run the helper by hand, for a developer).
- You may NOT edit `js/commands*.js`, `js/db.js` or `js/ui.js`. If the connector needs something
  from them, stop and report the gap.
- LF line endings. Playwright and Chromium are pre-installed; install nothing.

## Report (under 50 lines)

Files added and changed; anything in this brief you did differently and why; gaps you hit; the
two suite result lines and your new files' result lines; what you did not verify.
