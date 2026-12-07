# Assistant connector — the helper

`server.js` is the helper an AI assistant in Claude Desktop talks to. It is plain Node 18+ with no
dependencies: nothing to install. It holds no data and no rules; it hands each request to the
Core Facility Tracker tab you have open, which runs it through `Commands.runExternal` and, for
anything that changes a record, waits for you to press Allow.

## Run it by hand

```bash
CFT_PAIRING_CODE="$(node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))")" node connector/server.js
```

It speaks MCP (JSON-RPC, one JSON object per line) on stdin/stdout and listens on
`127.0.0.1:47821` for the tab. In the app: turn on Admin Mode first (the Assistant Connection card needs it to turn the
connection on, to save the port or the code, and to make, show or copy the code; turning it off never does), then Settings,
Assistant Connection, enter the port and the same pairing code, and turn it on. A connection that is on keeps working when
Admin Mode is switched off. The app must be opened from a web address (`https://…` or
`http://localhost`), not as a file, because the check below needs the browser's Web Crypto.

| Setting | Meaning |
|---|---|
| `CFT_PORT` | Port to listen on (default 47821). |
| `CFT_PAIRING_CODE` | The pairing code: **at least 20 characters**, chosen by you (a long random one, as above, or the one the app's Generate Code makes). A shorter one, or the extension's own placeholder text (`${user_config.…}`, what arrives when the setting was never filled in), does not stop the helper: it keeps speaking MCP but opens no port, and `connector_status` and every other tool answer (as an error) with a plain sentence telling the person to set the Pairing Code in the extension and restart it; the developer's message goes to stderr. Without it, 24 random characters are made on first start and kept in `~/.core-facility-connector/pairing-code` (mode 600); the path is printed once on stderr when the helper starts, and is not given to the assistant. Installed as an extension, Claude Desktop sets this from the Pairing Code setting. |

The code is never sent over HTTP by either side and never appears in a tool result. A request whose
`Host` is not `127.0.0.1:<port>` or `localhost:<port>` is refused.

## How the tab and the helper trust each other

Anything on this computer can listen on a port, and any web page can try to reach the helper's
port, so each side proves it knows the pairing code before it is believed. Both use HMAC-SHA-256
(Web Crypto in the tab, Node's `crypto` here). The two directions carry different labels, and both
name the helper's port, so one proof can never be replayed as the other, and a stand-in listening on
a different port cannot relay a real helper's answers.

1. The tab sends `GET /hello?nonce=N` — N is 32 random bytes in hex, and nothing derived from the code.
2. The helper answers `{ app, version, proof, challenge }`:
   `proof = HMAC(code, "cft-helper-v1|<port>|N")`, and `challenge` is 32 random bytes that work once
   and for 60 seconds (see "Challenges" below). A `/hello` without a nonce is detection only and proves
   nothing.
3. The tab checks the proof, comparing without stopping at the first difference. If it does not
   match, the listener is the wrong program or the code is wrong: the tab shows "wrong-code", sends
   nothing further, and serves no lookup from it.
4. Only then does the tab open `GET /events` with `Authorization: Bearer C.T`, where C is the
   challenge and `T = HMAC(code, "cft-tab-v1|<port>|C")`. The helper checks T in constant time and
   spends C. The token is never put in a URL.
5. That `C.T` is the session token for this stream: every `POST /result` carries it, and it stops
   working the moment the stream closes. A second tab connecting replaces the first and the first
   is told (`replaced`); it tries again every 30 seconds.

There is no lockout. A request without a valid token gets a bare `401` and nothing more, however many
come; a valid session token is never refused because of anyone else's bad requests. (A lockout was
tried and removed: the token is a 256-bit HMAC, so guessing it online is hopeless, and a lockout could
be set off by any web page with a few unauthenticated requests, which then turned the real tab away
while a change it had allowed was already made.) Request bodies are capped at 2 MB. The tab, for its part, lets at most 3 requests wait behind the one on
screen (the rest get a `busy` answer), caps one event at 2 MB, and drops a refused response's body. A refused or lost `POST /result` is tried again three times (after 0.3, 0.9 and 2 s; not after a `401` or `409`, which no retry can change); if the answer still cannot be delivered after a change was made, the tab tells the person so in a toast.

Where the app is open in a page without Web Crypto (a `file://` page in some browsers), the tab says
the connection needs a web address and sends nothing. It never falls back to sending the code.

### Challenges

A challenge is 64 hex characters: 10 random bytes, the moment it stops being good (6 bytes, milliseconds
since 1970) and the first 16 bytes of `HMAC-SHA-256(key, random || expiry)`, where `key` is made when the
helper starts and never leaves it. The helper recognises a challenge it issued by recomputing that mark,
so it keeps no table of them: however many times anything calls `/hello`, nobody's challenge is pushed
out. The only state is the list of challenges already spent, kept until their own expiry; a challenge
goes onto it only when a valid token for it arrives (which needs the pairing code), so it cannot be
filled by a stranger. A challenge is refused when its mark does not match (made up, altered, or issued
by another run of the helper), when it has expired, or when it was used before.

The short version for a developer: the code proves *who*, the challenge makes each proof good once,
and the port stops a relay. The code can still be guessed offline from a `/hello` answer, which is
why it must be long and random.

## The tool list

The tools are `tools.json`, a snapshot of `Commands.list({ assistant: true })`: every command except those
defined with `internal: true`, a lookup only a person at the app can use (`security.flags` is only for a person at the app: it is not offered, and the app answers it as an unknown command
if the helper asks for it by name, whatever Admin Mode the assistant is granted). After adding or changing a command:

```bash
node connector/build-tools.js
```

`test/unit/connector-tools.test.js` fails until the snapshot matches. Each write tool also takes
an optional `dryRun`, which the helper takes out of the arguments and passes beside them.
`connector_status` is the helper's own tool; it says whether a tab is connected and where the
pairing code is shown, but never the code or the file's path. (With no usable pairing code it, like every tool, answers with the sentence about the extension's Pairing Code instead.)

## Admin Mode changes are requested, never taken (owner's ruling A2)

A tool whose description ends "Needs Admin Mode." is not closed to the assistant, but it works only while a person has switched
on "Let the Assistant Request Admin Changes" in the app's Settings (off by default; turning it on needs Admin Mode and a
confirmation) and Admin Mode is on in the app. The helper cannot know either, holds no rule and cannot grant anything: the tab
decides `trusted.admin` for each request from its own storage and decides it again when the person presses Allow, and nothing a
request carries can say otherwise. Without it a tool answers `admin-required` in one fixed sentence and no dialog opens. With it,
every change still waits for the person's Allow in an Assistant Request dialog that says "This change needs Admin Mode."; there is
no setting that lets a change through without that dialog. Settings, backups, clearing data, list terms, renames and files are not
commands and stay out of reach, and the security flags stay unknown to the assistant. The helper only tells the assistant this, in its
`instructions` and in `connector_status` (`adminRequests`, the sentence `ADMIN_SENTENCE` in `server.js`).

## Contact details are hidden from the assistant (owner's ruling D1)

Whatever the assistant reads goes to the company that runs it, and a lookup needs no approval, so a
person's email, mobile, Work ID, ORCID iD and Other ID are **hidden by default**: they read `"[hidden]"`
(an empty one stays empty), a search looks only at the text the assistant is shown, and every message, question and change summary that
quotes one, a former one included, has it replaced. What the assistant types is never written back to it in any form: while they are hidden its copy of a result is built, not filtered (a refusal is its code, the command's own field name and one fixed sentence; a change's message is made from its title and its data keeps only numbers, dates, times, ids and a few fixed words, each date or time on its own and never inside a sentence; a lookup repeats nothing of the request and starts with one fixed sentence made from its title, "<Title>: here is the answer.", its counts, totals and amounts being plain numbers in `data`: no number is ever written inside a text that is hidden by value, because "1 booking shown of 1220" would read `[hidden]` for a person whose Work ID is 1220), so a guess reads the same right or wrong and the answers are terse by design. The helper does none of that and holds nothing: the rule is one place in the
app, `Commands.runExternal` (`trusted.contacts`, from the Settings switch "Let the Assistant See Contact
Details", which only a person with Admin Mode can turn on), so what the tab posts to `POST /result` is
already minimised. The approval dialog still shows the person the full text, through
`Commands.forPerson(result)`, which the tab never posts. The helper only tells the assistant, in its
`instructions` and in `connector_status` (`contactDetails`), what `"[hidden]"` means, why the answers are short and where the person
changes it. See `docs/plans/1.14.0-command-layer/rulings.md`, ruling D1, and `js/commands.js`.

The helper answers an `initialize` with the client's `protocolVersion` only when it is one of
`2024-11-05`, `2025-03-26`, `2025-06-18`, otherwise the newest of those. It never replies to a
message that has no id. A second `tools/call` under a request id that is still waiting is dropped: a line goes to stderr and nothing is written to the client, because any answer under that id would be taken for the first call's.

## The Claude Desktop extension

`node connector/build-bundle.js` writes `connector/dist/core-facility-connector.mcpb`, the file a
facility manager installs in Claude Desktop (Settings, Desktop app, Extensions, Advanced settings,
Install Extension). It is committed, so it can be downloaded without any tools. A bundle is a ZIP
with `manifest.json` at its root; the script writes one with Node's `zlib` instead of the official
`mcpb pack`, so nothing has to be installed. `node connector/build-bundle.js --check` exits 1 when
the committed file differs in content from its sources, and `test/unit/connector-bundle.test.js` fails
the same way. Rebuild after any change to `server.js`, `tools.json`, `manifest.json`,
`bundle-readme.md` or `icons/icon-512.png`, and at every release (the manifest version, the helper's
`HELPER_VERSION` and `APP_VERSION` are one number).

`manifest.json` follows manifest version 0.3 (`github.com/anthropics/mcpb`, MANIFEST.md): a `node`
server whose `mcp_config` runs `node ${__dirname}/server/server.js`, and two `user_config` settings
the person fills in when installing: **Pairing Code** (a required, sensitive string, passed as
`CFT_PAIRING_CODE`; the helper says so in every answer if it has fewer than 20 characters) and **Port** (an optional number defaulting
to 47821, passed as `CFT_PORT`). The app's Settings card has Generate Code and Copy (both need Admin Mode) so the person
can make the code there and paste it into the extension. A Port left empty may reach the helper as
the literal text `${user_config.port}` (UNVERIFIED how Claude Desktop substitutes an unset optional
value); the helper treats that, and an empty value, as the default.

### Time limits (what is known, and what is not)

The helper waits up to 5 minutes for the person; the tab lets go at 290 s. A client may give up
sooner. Evidence, none of it from Anthropic's own documentation of Claude Desktop:

- The MCP TypeScript SDK's default request timeout is 60 s (`DEFAULT_REQUEST_TIMEOUT_MSEC = 60000`
  in `src/shared/protocol.ts`), `resetTimeoutOnProgress` is documented as `Default: false`, and on a
  timeout it sends `notifications/cancelled` and fails the request.
  The MCP specification says implementations SHOULD time requests out, MAY reset the clock on
  progress, and SHOULD cap the total (modelcontextprotocol.io, basic/lifecycle#timeouts).
- Users report Claude Desktop cutting off local tool calls at about 60 s (a report on claudeissues.com
  that could not be opened from here) and at about 240 s with `notifications/cancelled` logged at
  exactly +4:00 (github.com/anthropics/claude-code issue 65643); neither is confirmed by Anthropic, and
  it is **UNVERIFIED** whether Claude Desktop resets its timer on progress notifications.

So the helper does not rely on a long wait: for a `tools/call` that carries `_meta.progressToken` it
sends `notifications/progress` (increasing, with a message) every 15 s until the call ends; it honours
`notifications/cancelled` for a request that is on screen or queued (the tab is told, the dialog
closes, a late Allow is turned away with 409 and changes nothing); and its "not approved in time"
answer tells the assistant not to retry blindly but to ask the person to look at the app and check
Recent Assistant Changes. A change allowed after a client gave up WITHOUT sending `cancelled` is still
made, and shows in Recent Assistant Changes; the manual says so.

## Tests

```bash
TZ='Asia/Jerusalem' node --test test/unit/connector-server.test.js test/unit/connector-tools.test.js test/unit/connector-bundle.test.js
TZ='Asia/Jerusalem' node --test test/browser/assistant-connector.spec.js   # needs Playwright
```
