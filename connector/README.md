# Assistant connector — the helper

`server.js` is the helper an AI assistant in Claude Desktop talks to. It is plain Node 18+ with no
dependencies: nothing to install. It holds no data and no rules; it hands each request to the
Core Facility Tracker tab you have open, which runs it through `Commands.runExternal` and, for
anything that changes a record, waits for you to press Allow.

## Run it by hand

```bash
CFT_PAIRING_CODE=choose-a-code-of-8-or-more node connector/server.js
```

It speaks MCP (JSON-RPC, one JSON object per line) on stdin/stdout and listens on
`127.0.0.1:47821` for the tab. In the app: Settings, Assistant Connection, enter the port and the
pairing code, and turn it on.

| Setting | Meaning |
|---|---|
| `CFT_PORT` | Port to listen on (default 47821). |
| `CFT_PAIRING_CODE` | The pairing code (at least 8 characters). Without it, 24 random characters are made on first start and kept in `~/.core-facility-connector/pairing-code` (mode 600). |

The code is never sent to the tab and never appears in a tool result. Only `GET /hello` answers
without it. A request whose `Host` is not `127.0.0.1:<port>` or `localhost:<port>` is refused.

## The tool list

The tools are `tools.json`, a snapshot of `Commands.list()`. After adding or changing a command:

```bash
node connector/build-tools.js
```

`test/unit/connector-tools.test.js` fails until the snapshot matches. Each write tool also takes
an optional `dryRun`, which the helper takes out of the arguments and passes beside them.
`connector_status` is the helper's own tool.

## Tests

```bash
TZ='Asia/Jerusalem' node --test test/unit/connector-server.test.js test/unit/connector-tools.test.js
TZ='Asia/Jerusalem' node --test test/browser/assistant-connector.spec.js   # needs Playwright
```
