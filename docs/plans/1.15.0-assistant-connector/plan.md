# Plan: 1.15.0 — assistant connector (MCP helper for Claude Desktop)

Base: `main` at `d3c052d` (release 1.14.0, the command layer). Branch `claude/sleepy-hamilton-1447oe`.

## Objective

Let an AI assistant in Claude Desktop read and change the facility's records in plain language,
under exactly the rules the dialogs follow, with a person approving every change in the app.

## Decisions (owner)

- Every change (create, edit, delete) needs the person's yes in the app. Lookups do not.
- The assistant never has Admin Mode: billing decisions stay in the app.
- The assistant may read contact details (it needs them to tell namesakes apart). The change
  history's typed input stays off unless asked for.

## Pieces

| Piece | Where | Role |
|---|---|---|
| Helper | `connector/` (packaged as a `.mcpb` for Claude Desktop) | Speaks MCP over stdio to Claude; holds no data and no rules; relays each call to the open tab. Plain Node, no dependencies. |
| Bridge | `js/bridge.js` | Connects the tab to the helper on localhost; turns each call into `Commands.runExternal`. Off by default; paired with a code. |
| Approval dialog, Settings card | `js/app.js`, `js/views.js` | Shows what the assistant wants to do (from a dry run) and takes the yes or no; switches the connection on; lists recent assistant changes. |

The tool list is `Commands.list()`, so tools and rules cannot drift.

## Phase 0 — can the tab reach the helper? (done)

Measured in headless Chromium 158 with an HTTPS page and a plain-HTTP helper on 127.0.0.1
(`fetch` POST and Server-Sent Events):

| Page origin | Browser permission | Result |
|---|---|---|
| local (localhost) | n/a | works |
| public (as GitHub Pages is) | "local network access" not granted | blocked: "Permission was denied" |
| public | "local network access" granted | works |

The older `Access-Control-Allow-Private-Network` header made no difference either way.

Consequences:
- Transport: `fetch` + Server-Sent Events to `http://127.0.0.1:<port>`, with CORS limited to the
  app's origin. No WebSocket library needed, so the helper stays dependency-free.
- The person must allow one browser prompt ("access devices on your local network") the first
  time. The Settings card must say so, and must explain a denied prompt in plain words.
- NOT measured: Firefox, Safari, Edge, tablets. Safari is the likely problem; if it cannot
  connect, the fallback is to open the app from the helper itself (`http://localhost:<port>/`),
  which is a different storage origin and so needs a backup/restore to move data.

## Phases

1. Command-layer gaps the 1.14.0 reviews listed: a "today / now / timezone" lookup; `since` /
   `until` on `changes.list`; size limits on text inputs; project cost for a date range; one
   question, not two, for an assistant's Admin Mode decision.
2. Bridge + helper, read-only tools.
3. Approval dialog, write tools, Settings card, pairing.
4. Package (`.mcpb`), manual chapter, release 1.15.0.

## Out of scope

ChatGPT (needs a hosted server or OpenAI's tunnel), Settings changes, file uploads, backup and
restore, undo.
