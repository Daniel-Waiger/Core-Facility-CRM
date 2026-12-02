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
`127.0.0.1:47821` for the tab. In the app: Settings, Assistant Connection, enter the port and the
same pairing code, and turn it on. The app must be opened from a web address (`https://…` or
`http://localhost`), not as a file, because the check below needs the browser's Web Crypto.

| Setting | Meaning |
|---|---|
| `CFT_PORT` | Port to listen on (default 47821). |
| `CFT_PAIRING_CODE` | The pairing code: **at least 20 characters**, chosen by you (a long random one, as above, or the one the app's Generate Code makes). The helper refuses to start with a shorter one. Without it, 24 random characters are made on first start and kept in `~/.core-facility-connector/pairing-code` (mode 600); the path is printed once on stderr when the helper starts, and is not given to the assistant. Installed as an extension, Claude Desktop sets this from the Pairing Code setting. |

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
   and for 60 seconds. (Only the last 50 unspent challenges are kept.) A `/hello` without a nonce
   is detection only and proves nothing.
3. The tab checks the proof, comparing without stopping at the first difference. If it does not
   match, the listener is the wrong program or the code is wrong: the tab shows "wrong-code", sends
   nothing further, and serves no lookup from it.
4. Only then does the tab open `GET /events` with `Authorization: Bearer C.T`, where C is the
   challenge and `T = HMAC(code, "cft-tab-v1|<port>|C")`. The helper checks T in constant time and
   spends C. The token is never put in a URL.
5. That `C.T` is the session token for this stream: every `POST /result` carries it, and it stops
   working the moment the stream closes. A second tab connecting replaces the first and the first
   is told (`replaced`); it tries again every 30 seconds.

After 5 failed authentications in a minute, the helper answers `429` to everything but a preflight
and detection for 60 seconds (one counter for the whole helper: it serves one person). Request
bodies are capped at 2 MB. The tab, for its part, lets at most 3 requests wait behind the one on
screen (the rest get a `busy` answer), caps one event at 2 MB, and drops a refused response's body.

Where the app is open in a page without Web Crypto (a `file://` page in some browsers), the tab says
the connection needs a web address and sends nothing. It never falls back to sending the code.

The short version for a developer: the code proves *who*, the challenge makes each proof good once,
and the port stops a relay. The code can still be guessed offline from a `/hello` answer, which is
why it must be long and random.

## The tool list

The tools are `tools.json`, a snapshot of `Commands.list()`. After adding or changing a command:

```bash
node connector/build-tools.js
```

`test/unit/connector-tools.test.js` fails until the snapshot matches. Each write tool also takes
an optional `dryRun`, which the helper takes out of the arguments and passes beside them.
`connector_status` is the helper's own tool; it says whether a tab is connected and where the
pairing code is shown, but never the code or the file's path.

The helper answers an `initialize` with the client's `protocolVersion` only when it is one of
`2024-11-05`, `2025-03-26`, `2025-06-18`, otherwise the newest of those. It never replies to a
message that has no id, and a second call under a request id that is still waiting is refused.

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
`CFT_PAIRING_CODE`; the helper insists on 20 characters) and **Port** (an optional number defaulting
to 47821, passed as `CFT_PORT`). The app's Settings card has Generate Code and Copy so the person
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
