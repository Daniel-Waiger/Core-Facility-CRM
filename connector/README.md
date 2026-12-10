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
`127.0.0.1:47821` for the tab and, since 1.19.1, for other copies of itself (see "Several copies, one port":
a copy that finds the port taken by another copy does not stop, it passes its requests on to that one). In the app: turn on Admin Mode first (the Assistant Connection card needs it to turn the
connection on, to save the port or the code, and to make, show or copy the code; turning it off never does), then Settings,
Assistant Connection, enter the port and the same pairing code, and turn it on. A connection that is on keeps working when
Admin Mode is switched off. The app must be opened from a web address (`https://…` or
`http://localhost`), not as a file, because the check below needs the browser's Web Crypto.

| Setting | Meaning |
|---|---|
| `CFT_PORT` | Port to listen on (default 47821). Every copy of the helper that is meant to reach the same tab uses the same port: one holds it, the others pass their requests on to it (see "Several copies, one port"). |
| `CFT_PAIRING_CODE` | The pairing code: **at least 20 characters**, chosen by you (a long random one, as above, or the one the app's Generate Code makes). A shorter one, or the extension's own placeholder text (`${user_config.…}`, what arrives when the setting was never filled in), does not stop the helper: it keeps speaking MCP but opens no port, and `connector_status` and every other tool answer (as an error) with a plain sentence telling the person to set the Pairing Code in the extension and restart it; the developer's message goes to stderr. Without it, 24 random characters are made on first start and kept in `~/.core-facility-connector/pairing-code` (mode 600); the path is printed once on stderr when the helper starts, and is not given to the assistant. Installed as an extension, Claude Desktop sets this from the Pairing Code setting. |

The code is never sent over HTTP by either side and never appears in a tool result. A request whose
`Host` is not `127.0.0.1:<port>` or `localhost:<port>` is refused.

## How the tab and the helper trust each other

Anything on this computer can listen on a port, and any web page can try to reach the helper's
port, so each side proves it knows the pairing code before it is believed. Both use HMAC-SHA-256
(Web Crypto in the tab, Node's `crypto` here). The two directions carry different labels, and both
name the helper's port, so one proof can never be replayed as the other, and a stand-in listening on
a different port cannot relay a real helper's answers. (A third label is for another copy of the helper,
see "Several copies, one port".)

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

## Several copies, one port

**The problem (seen on Windows on 9 December 2026).** Claude Desktop can start more than one copy of the extension's helper
at the same time: one in the background, one for a chat in Claude Desktop, one for a chat reached from another device. Only one
process can hold the port the tab connects to. Before 1.19.1 a later copy said "Port 47821 is already in use", reported
`helperListening: false` and never tried again, so the assistant in that chat had no access, and closing the copy that held the
port did not help.

**What happens now.** The copy that gets the port serves the tab exactly as described above. A copy that finds the port taken
keeps running and does two things:

1. **It passes its requests on.** For each tool call (and for `connector_status`) it first asks the holder who it is, with the same
   first two steps the tab uses: `GET /hello?nonce=N`, and the holder must answer with `proof = HMAC(code, "cft-helper-v1|<port>|N")`
   and a one-use challenge C. Only when the proof matches does the copy send anything derived from the code:
   `POST /peer/call` (or `POST /peer/status`) with `Authorization: Bearer C.P`, where `P = HMAC(code, "cft-peer-v1|<port>|C")`.
   The holder checks P in constant time and spends C, so each token is good for one request. The body of `/peer/call` is
   `{ command, input, dryRun, from }` (`from` says which copy is asking, see below): the command must be one in the holder's own `tools.json` and the input must be an object, and
   `dryRun` counts only when it is exactly `true` and the command is not a lookup. The holder puts the call in the same queue as its
   own (one request on screen at a time, as before) and answers `{ kind: "result", text, isError }`, or `not-connected`, `timeout` or
   `lost`. So every copy reaches the one tab that is paired, and the app is paired once.

   The holder answers `200` at once and, while the call waits, sends a space every 15 seconds (`PEER_KEEPALIVE_MS`); the JSON comes
   after them. A holder that stays silent for 45 seconds is treated as gone and the call gets the "connection lost" sentence, but a call
   that waits in the queue, however long, waits exactly as it would with one copy. Asking the holder who it is (`/hello` and
   `/peer/status`) must be finished within 3 seconds (`PEER_PROBE_MS`), so a program that answers a byte at a time cannot hold a call
   up, and a call the client withdraws meanwhile is answered at once. A `401` to `/peer/call` straight after a good proof is asked once
   more from the start, because the holder may have exited in between and another copy, which never issued that challenge, taken the
   port; only a second `401` means an older helper. A `401` is given before the request is read, so asking again cannot run a call twice.
2. **It tries the port again every 2 seconds** (`REBIND_MS`, `CFT_REBIND_MS` for tests). When the holder exits, one of the other
   copies takes the port, and the tab connects to it on its own: it retries as it always did, 2 seconds after it lost the stream and
   then with longer waits up to 30 seconds. Nobody has to press anything in the app.

A call that was withdrawn by the client (`notifications/cancelled`, or the copy that passed it on going away) is withdrawn at the
holder too, and the tab is told, as for a call of the holder's own. Progress notifications are sent by the copy the client talks to.

**A call is never sent twice.** While nothing has been sent (the holder did not answer `/hello`, something else answered, or the holder's port refused the connection before the call was posted), the
copy tries to take the port itself and, if it gets it, serves the call from there; if yet another copy took the port first, it passes
the call on to that one, once. As soon as the call has left for the holder, a broken connection is answered with the "connection
lost" sentence ("The connection to Core Facility Tracker was lost before it answered. Check the app to see whether the change was
made.") and the call is not tried again, because the tab may already have made the change.

**When sharing is not possible** a tool call answers, as an error, with one of these sentences (`connector_status` gives the same
sentence as its `message`, with `helperListening: false`), and the copy keeps trying the port:

| The port is held by | The sentence |
|---|---|
| A program that accepts the connection and then says nothing within 3 seconds, or drops it (it may be a slow copy of this helper) | The "could not use port" sentence of the last row, not the one below: the helper does not claim the port is held by another program |
| A program that is not this helper (it answers, but not as this helper does) | "Port 47821 on this computer is in use by another program, so this helper cannot reach Core Facility Tracker. Close that program, or choose another port in the extension's settings and the same one in Settings, Assistant Connection, in the app." |
| A helper that did not prove it knows this copy's pairing code | "Port 47821 is held by what looks like another copy of this helper that was started with a different pairing code, so this copy cannot use its connection. Give every copy of the extension the same Pairing Code, then quit Claude Desktop completely and start it again." |
| A helper from before 1.19.1 (it proves the code, then answers `401` or `404` to `/peer/...`) | "Port 47821 is held by an older copy of this helper, which cannot share its connection. Quit Claude Desktop completely and start it again, so that every copy is the current version." |
| A helper that proves the code and refuses the request for another reason | "The copy of this helper that holds the connection to Core Facility Tracker did not accept the request. Quit Claude Desktop completely and start it again, so that every copy is the same version." |
| Nothing that answers, and the port still cannot be taken | "The helper could not use port 47821 just now. Try again in a moment. If it keeps happening, quit Claude Desktop completely and start it again." |

(The port in a sentence is the one the helper was given.) A request over the holder's 2 MB cap is refused by the holder with `413`, and
the sentence for that is "The request is too large to pass on to Core Facility Tracker. Send less in one request."

**`connector_status` from a copy that passes its requests on** has `helperListening: true`, `viaAnotherCopy: true` and, when the tab is
connected, the message "Core Facility Tracker is open and connected, through another copy of this helper that holds the port."
`helperListening` means that a helper holds the port and this copy can use it: this copy itself, or another one.

**Which copy holds the port (for looking into a problem).** `connector_status` also names the copies, after `helperListening` /
`viaAnotherCopy`:

- `thisCopy`: the copy the assistant is talking to, `{ pid, startedAt, client, mode, holdsPort }`: its process id (the number Task
  Manager shows in its PID column), when it started, the name and version its client gave when it connected (for example
  `claude-ai 0.1.0`; empty in remote mode, which serves many sessions), `stdio` or `remote`, and whether it holds the port.
- `portHolder`: the copy that holds the port, in the same form without `holdsPort`. It is this copy when it holds the port; it is left
  out when the holder does not say (a helper from before this was added, another program, or no pairing code).
- `otherCopies`: the copies the holder has heard from in the last 10 minutes, at most 20, each `{ pid, client, startedAt, lastSeen,
  calls }` (`calls`: how many requests it passed on). A copy never lists itself; the field is left out when the list is empty.

The helper cannot know which chat a copy belongs to: it knows only its own process id, when it started and what its client said
about itself. A copy says who it is in the body of `/peer/call` and `/peer/status` (`from`), so it travels only after the holder's
proof, like everything else there. Every identity, this copy's own and whatever another copy sends in either direction, is cleaned
before it is kept, logged or shown (`cleanIdentity`: a process id must be a whole number from 1 to 4294967295, the client keeps only
letters, digits, spaces, dots, dashes and underscores and is cut at 60 characters, a start time must be a plain UTC timestamp, any
other key is dropped), and the answer goes through the same scrub that takes the pairing code and the remote key out. The helper's
log line "Port N is already in use by another copy of this helper" names the holder in the same way, for example "(version 1.19.1,
process 1234, started by claude-ai 0.1.0)". Note that a process id and a client name are given to the assistant, and so to the
company that runs it, like every tool answer.

**Why this is safe, and what it costs.**

- **Proof before anything is sent.** A copy sends nothing derived from the pairing code until the holder of the port has proved it
  knows the code, exactly as the tab requires. A program that merely listens on the port learns a random nonce and nothing else.
- **A label of its own.** The peer token is made with `cft-peer-v1`, the tab's with `cft-tab-v1`, the helper's proof with
  `cft-helper-v1`, and all three name the port. A tab token does not open `/peer/...`, a peer token does not open `/events` or
  `/result`, and neither works on another port.
- **One use.** Each peer token is tied to a challenge the holder issued a moment ago and spends on first use (see "Challenges"), so
  a token that was seen cannot be used again.
- **Never a web page.** A request to `/peer/call` or `/peer/status` that carries an `Origin` header is refused with `403`, even with a
  good token (a browser puts that header on such a request; another copy of the helper never does), and no answer from those
  two paths carries a CORS header: a browser's preflight question (`OPTIONS`) to any `/peer/...` path is refused with a bare `403`. The `Host` check and the bare `401` for a missing or wrong token apply as to every other path.
- **Only the helper's own tools.** `/peer/call` accepts a command only if it is in the holder's own `tools.json` (otherwise `400`),
  and only with an input that is an object (otherwise `400`); `dryRun` counts only when it is exactly `true` and the command is not
  a lookup.
- **The holder makes the answer text** and takes the pairing code (and, in remote mode, the key) out of it, replacing it with
  `[removed]`; the copy that passes it to its client cleans it once more.
- **Nothing else moved.** `Commands.runExternal` and `js/bridge.js` are unchanged. Every change still waits for Allow in the app,
  lookups and trial runs answer without it as before, contact details stay hidden by default, and the tab cannot tell (and does
  not need to know) which copy a request came through.

**The cost.** A program on this computer that knows the pairing code can now send requests through a running helper, by speaking
to `/peer/call`. Before 1.19.1 a program with the code could already pose as the helper (when the port was free) or as the tab, so
the code guards what it guarded before, but this is one more way in for whoever has it: keep it long, random and private. What such
a program can do is what the assistant can do: lookups without approval, and changes only after a person presses Allow in the app.

**Remote mode does not share.** `--remote` still refuses to start when the tab port is taken (see below): it would be a public
address in front of a connection it does not hold. A remote-mode helper that does hold the port accepts Claude Desktop's copies
as peers like any other holder.

**After updating.** Install the extension again from the new `core-facility-connector.mcpb`, then quit Claude Desktop completely and
start it again, so that no copy from before 1.19.1 is left holding the port (such a copy cannot share, and the newer ones then answer
with the "older copy" sentence above).

**UNVERIFIED.** This was tested with several copies of the helper started by the test suite on Linux
(`test/unit/connector-server.test.js`, "several copies, one port"). It has not been run on Windows or with the real Claude Desktop:
how many copies Claude Desktop starts, when it stops them, and whether it stops a copy from before the update when the extension is
installed again are not known.

## The tool list

The tools are `tools.json`, a snapshot of `Commands.list({ assistant: true })`: every command except those
defined with `internal: true`, a lookup only a person at the app can use (`security.flags` is only for a person at the app: it is not offered, and the app answers it as an unknown command
if the helper asks for it by name, whatever Admin Mode the assistant is granted). After adding or changing a command:

```bash
node connector/build-tools.js
```

`test/unit/connector-tools.test.js` fails until the snapshot matches. Each write tool also takes
an optional `dryRun`, which the helper takes out of the arguments and passes beside them.
`connector_status` is the helper's own tool; it says whether a tab is connected (asking the copy that holds the port when
this one does not, and then adding `viaAnotherCopy: true`, see "Several copies, one port") and where the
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
server whose `mcp_config` runs `node ${__dirname}/server/start.js` (an entry file that always starts the helper, however Claude Desktop loads it; `server.js` itself starts only when run directly), and two `user_config` settings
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

## Remote use from claude.ai (advanced)

**What it is.** `node connector/server.js --remote` (or `CFT_REMOTE=1`) runs the helper's usual face for the tab AND a
second face for claude.ai: a Streamable HTTP MCP endpoint (specification 2025-06-18) at `/mcp` on
`127.0.0.1:<CFT_REMOTE_PORT>` (default 3000). The endpoint is bound to the loopback address only; an ngrok tunnel
(`ngrok http 3000 --url https://<your domain>`) is what makes it reachable from claude.ai. In remote mode stdin is not
used for MCP and closing it does not stop the helper. Everything else is as before: the helper holds no data, every call
goes to the open tab and every change waits for **Allow at the PC**. There is no way to approve remotely.

**Security model.**
- The address is public. Every request to `/mcp` must carry `Authorization: Bearer <CFT_REMOTE_KEY>`, compared in constant
  time. A missing or wrong key is a bare `401` with `WWW-Authenticate: Bearer` and no reason; there is no lockout (anyone
  could set it off). Any other path is `404`.
- The key is at least 32 characters, must differ from the pairing code, and is never logged or put in a response (a result
  that holds it, or the pairing code, has it replaced by `[removed]`). Remote mode refuses to start (a plain sentence on
  stderr, exit code 1) for a missing or short key, a key equal to the pairing code, or no usable pairing code.
- A request with an `Origin` header outside `CFT_REMOTE_ORIGINS` (default `https://claude.ai,https://claude.com`) gets
  `403`; no CORS headers are ever sent. An `MCP-Protocol-Version` header must be one of the versions the helper knows.
- Sessions: `initialize` returns an `Mcp-Session-Id` (128 random bits); other requests without a known id get `404`. At most
  50 sessions, one idle for 24 hours is dropped, `DELETE /mcp` ends one. `GET /mcp` is `405`.
- A `tools/call` is answered as a server-sent stream when the client accepts `text/event-stream` (a comment line every 15 s, and
  `notifications/progress` when the call has a progress token), otherwise as JSON when the result is ready. If the client
  closes the connection first, the call is withdrawn exactly as `notifications/cancelled` does and the tab is told.
- What passes through the tunnel and to the company that runs the assistant is what the assistant reads; people's contact
  details are still hidden from it by default (see the app's Settings). The ngrok service sees the traffic of its tunnel.
- If another copy of the helper (Claude Desktop's extension) holds the tab port, remote mode says to turn the extension off
  while it runs and exits with code 1. This is still so in 1.19.1: remote mode never passes its requests on to another copy. A
  remote-mode helper that holds the port does accept Claude Desktop's copies as peers (see "Several copies, one port").

**Setup (Windows).** Install Node 18+ and ngrok (`winget install ngrok.ngrok`, then `ngrok config add-authtoken <token>`).
Run `connector\remote\start-remote.ps1`: the first time it creates `connector/remote/.env` from `.env.example` with a fresh random
`CFT_REMOTE_KEY` and stops; fill in `CFT_PAIRING_CODE` (Settings, Assistant Connection) and `NGROK_URL` and run it again. It starts
the helper and the tunnel; Ctrl+C stops both. `start-remote.ps1 -CopyKey` copies the key to the clipboard without printing it.
`.env` is git-ignored and is never part of the extension bundle. Settings read from `.env`: `CFT_PAIRING_CODE`, `CFT_PORT`,
`CFT_REMOTE_KEY`, `CFT_REMOTE_PORT`, `CFT_REMOTE_ORIGINS`, `NGROK_URL`; a variable already in the environment wins.
In claude.ai: Customize, Connectors, Add custom connector, URL `https://<your ngrok domain>/mcp`, and the request header
`Authorization` with the value `Bearer <key>`.

**Stopping it.** Ctrl+C in the script's window (stops the tunnel and the helper). Then the public address no longer answers.
To revoke the key, change `CFT_REMOTE_KEY` in `.env` and start again.

**UNVERIFIED** (not tested against the real services): the exact claude.ai menu names and whether its custom connector accepts a
fixed `Authorization` header; how long claude.ai waits for a tool result (the helper sends progress and comments, but whether
claude.ai resets its timer on them is unknown); ngrok's free plan may show a browser warning page on a first visit in a
browser, which a server-to-server call should not meet, and its other free-plan limits. `start-remote.ps1` was written without
being run on Windows.

## Tests

```bash
TZ='Asia/Jerusalem' node --test test/unit/connector-server.test.js test/unit/connector-tools.test.js test/unit/connector-bundle.test.js test/unit/connector-remote.test.js
TZ='Asia/Jerusalem' node --test test/browser/assistant-connector.spec.js   # needs Playwright
```

The tests for several copies sharing one port are the block "several copies, one port" in `connector-server.test.js` (they start
more than one helper on the same port), with one for remote mode in `connector-remote.test.js`.
