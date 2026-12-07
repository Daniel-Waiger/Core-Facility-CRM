# Handover: the AI assistant connector

Written 2026-12-07, at the end of the session that built and reviewed releases 1.15.0 to 1.16.2.
State of `main`: `64374ec` (merge of PR #64). App version **1.16.2**.

Claims marked **[Unverified]** were not checked in this session.

## 1. What it is, in one paragraph

An AI assistant in **Claude Desktop** can look up and change the tracker's records in plain words.
It has two parts, and each has its own name:

| Part | Name | Where |
|---|---|---|
| The card in the app | **Assistant Connection** | Settings screen. Its switch is **Assistant Connection (this browser only)**. |
| The Claude Desktop extension | **Core Facility Tracker Connector** | File `connector/dist/core-facility-connector.mcpb`. Once installed, Claude Desktop lists it under Settings → Desktop app → Extensions. |

Every change the assistant asks for waits for a person's **Allow** in an approval dialog. That rule
is in the code, not only in the docs.

The developer reference is `CLAUDE.md`, section "Assistant connector". The owner's decisions are in
`docs/plans/1.14.0-command-layer/rulings.md`. The user guide is `docs/manual/ai-assistant.html`.

## 2. Releases and pull requests

| Version | PR | What it added |
|---|---|---|
| 1.14.0 | (earlier) | Command layer: every rule and write in one place, which is what the connector calls. |
| 1.15.0 | #54, #55 | The connector itself; Admin Mode as the permission level (A1); hidden-character rule (H1); five person identifiers (P10); one-off tags (B18); contact details hidden from the assistant (D1). |
| 1.16.0 | #56 | The assistant may *request* Admin Mode changes (A2). Each still waits for Allow, and only works while both the setting and Admin Mode are on. |
| 1.16.1 | #62 | "Nothing stays open" round. Assistant Connection card gated by Admin Mode. Gentler hidden-character rule for a person at the app; the assistant stays strict. Fixes for bookings stored by older versions. Hardening of contact hiding: linear-time scrubbing, the length-bound oracle, list ordering. |
| 1.16.2 | #63 | Demo sandbox dates move to today on each visit (`DB.shiftDemoDates`, `watchDemoDay`). Not connector work, but released in this session. |
| docs | #64 | Every doc says what the connector is called and where to find it, before explaining it. |

Every PR was reviewed by independent Opus reviewers until each gave a plain APPROVE, and merged only
with CI green.

Tests on `main`: unit **2672/2672**, browser **654/654**, both run at `TZ='Asia/Jerusalem'`.

## 3. The owner's rulings that must keep holding

- **A1:** Admin Mode is the permission level. Without it, a person can only work with bookings and inside existing projects.
- **A2:** the assistant has Admin Mode only while "Let the Assistant Request Admin Changes" AND Admin Mode are both on. Each change still waits for Allow.
- **"Coded, not guardrail":** there is no code path that runs a change without the approval dialog (`js/bridge.js`).
- **D1:** email, mobile, Work ID, ORCID iD and Other ID are hidden from the assistant by default.
  The assistant must not be able to confirm a guessed value without an Allow.
  Its copy of every answer is constructed from fixed parts, not filtered.
- **H1:** hidden characters become `_` and are flagged. Three strikes turn the assistant's connection off.
  A person at the app is judged more gently (owner-reversible default).
- **P10:** a person needs at least one of five identifiers.
- **B18:** a new tag typed without Admin Mode is a one-off tag on that booking only.

## 4. Decisions I made on the owner's behalf (reversible; the owner has not confirmed them)

1. The Assistant Connection card needs Admin Mode: to turn the connection on, save the port or code, and generate, show or copy the code. Turning it off is always open.
2. A person at the app keeps ordinary direction marks (Hebrew/Arabic text) without a flag. The assistant keeps the strict rule.

## 5. Open questions for the owner

- Hide more from the assistant? Today it still sees names, labs, departments, notes, projects, bookings, costs, staff hourly rates and grants.
- Use Sonnet instead of Haiku for GitHub steps? Two Haiku agents once made stray tool calls; the permission system blocked both.
- The money rule for "apply" discount on a lab name spelled as a variant: it currently writes 0 percent. Never ruled on.
- I offered to add one sentence to the manual's "What you need" section: "The connector needs a Windows or Mac computer; it cannot run on a tablet or phone." Not answered yet.

## 6. Known gaps, stated in the manual (by design, not defects)

- A phone number written exactly like a date inside a note is shown to the assistant.
- A stored phone number without its area code is not found inside a longer unbroken run of digits.
- Disguised spellings ("dana (at) x.org") are not recognised.
- An ID that is an ordinary word is hidden wherever that word appears.
- In the approval dialog, a value that starts or ends with 4 or more line breaks shows an extra `[LF]` marker (cosmetic).

## 7. Never verified by anyone

- A real **Claude Desktop** install of the `.mcpb` (all testing was automated, with a stand-in helper).
- Edge itself (Chromium was used), Firefox and Safari.
- The browser's local-network permission prompt when the app is opened from the `github.io` address.
- Whether Claude Desktop resets its timeout when the helper sends progress messages.

**Suggested first task for whoever picks this up:** install the bundle in a real Claude Desktop on
Windows or Mac and follow the manual chapter step by step. Report every word that differs from what
Claude Desktop actually shows.

## 8. Which devices can run it (asked at the end of the session)

The connector needs, on **one** computer:
- Claude Desktop;
- the helper running in the background (it listens only on `127.0.0.1`);
- the app open in Chrome or Edge.

| Device | Runs it? | Why |
|---|---|---|
| Windows or Mac computer | Yes (the intended setup) | |
| Windows tablet (Surface Pro, Galaxy Book tablets, ThinkPad X12 and similar) | **Probably** [Unverified] | Full Windows. [Unverified] Check whether Claude Desktop has a native ARM64 build for Qualcomm models. |
| iPad, any model | No | iPadOS cannot install Mac programs. The Claude app there is the mobile app, which takes no extensions. |
| Android (Galaxy Tab) | No | No Claude Desktop, and no background helper. |

[Unverified] The Claude mobile apps may support *remote* connectors (hosted on an internet server).
Building one would put the facility's data, or a relay to it, on a server. That reverses the app's
no-server design, so it is an owner decision, not a fix. It is tied to the sync question; see
`device-sync.md`.

## 9. How to work on it

- Run the tests (glob, not directory):
  - `TZ='Asia/Jerusalem' node --test 'test/unit/*.test.js'`
  - `TZ='Asia/Jerusalem' node --test 'test/browser/*.spec.js'`
- After changing a command, rebuild both files, in this order:
  - `node connector/build-tools.js`
  - `node connector/build-bundle.js`
- A release bumps these together:
  - `?v=` in `index.html` and `sw.js`;
  - `CACHE_VERSION` in `sw.js`;
  - `APP_VERSION` in `js/consts.js`;
  - `HELPER_VERSION` in `connector/server.js`;
  - `version` in `connector/manifest.json`;
  - a rebuilt bundle;
  - a `CHANGELOG.md` entry;
  - the hand-written lede and cards in `docs/index.html`.
- The process used: fix agents in parallel in separate worktrees → merge → both full suites → independent Opus review → fix → repeat until a plain APPROVE → merge with CI green on the exact head commit.
