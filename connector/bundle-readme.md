# Core Facility Tracker Connector

This extension lets Claude Desktop look up and change records in Core Facility Tracker, the
facility tracker that runs in your web browser. It is a small helper program that runs on this
computer. It stores nothing and decides nothing: it passes each request to the app you have open in
your browser, and every change waits for you to press Allow there.

Setup, in short:

1. In Core Facility Tracker, turn on Admin Mode (the switch in the top bar). The Assistant Connection card needs it to turn the connection on, to save its settings and to make, show or copy the code.
2. Install this file in Claude Desktop (Settings, Desktop app, Extensions, Advanced settings, Install Extension).
3. In Core Facility Tracker, open Settings, find Assistant Connection, press Generate Code, and copy the code.
4. Paste that code into this extension's Pairing Code setting.
5. Back in the app, press Save Connection Settings and turn the connection on.

Turning the connection off never needs Admin Mode. A connection that is on keeps working when you turn Admin Mode off.

By default Claude can do what a person without Admin Mode can do. If you switch on "Let the Assistant
Request Admin Changes" in the app's Settings (it needs Admin Mode), Claude can also ask for changes that
need Admin Mode, while Admin Mode is on; each still waits for your Allow.

People's contact details (email, mobile number, Work ID, ORCID iD and Other ID) are hidden from
Claude unless you allow them in the app's Settings, because whatever Claude reads goes to the company
that runs it.

Claude Desktop may start more than one copy of this helper at the same time. They share one connection
to the app, so you pair the app once and every chat can use it. After you update this extension, quit
Claude Desktop completely and start it again, so that no older copy is left running.

The full guide, with what each message means and how to turn it off, is the chapter "Using an AI
Assistant" in the Core Facility Tracker user manual.

The program is plain Node with no other software bundled. Its source is `server/server.js`.
