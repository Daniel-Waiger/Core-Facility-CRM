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
| `CFT_PAIRING_CODE` | The pairing code: **at least 20 characters**, chosen by you (a long random one, as above). The helper refuses to start with a shorter one. Without it, 24 random characters are made on first start and kept in `~/.core-facility-connector/pairing-code` (mode 600); the path is printed once on stderr when the helper starts, and is not given to the assistant. |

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

## Tests

```bash
TZ='Asia/Jerusalem' node --test test/unit/connector-server.test.js test/unit/connector-tools.test.js
TZ='Asia/Jerusalem' node --test test/browser/assistant-connector.spec.js   # needs Playwright
```
