# A Stick says that an app isn't connected before it starts (Ray 2026-12-24: "Help it on its weakness")

Asked to email somebody with no mailbox connected, a Stick wrote the email, got the owner's Approve, and only then found out that it could not send. Gmail's tools were hidden, but nothing said why; the other mailbox's tools were not hidden at all. `connect_app` knew only upstream's own catalogue, which this server does not have, and the Sticks app draws no `app_connect` card.

## How (`overlay/apps/sticks-engine/src/connect-card.ts`)

1. Each run that a person asked for starts with one line on what that person has not connected (`sticksRunNotes`, patch 0075), with the rule to show the card before it writes, drafts or looks up anything that needs it. "A mailbox" is one need: Gmail, Microsoft 365 or any other mailbox meets it. Work the engine scheduled itself (morning brief, a mailbox check) gets no such line and shows no card.
2. `connect_app` (patch 0105) asks `POST /internal/connect-card`, which posts one card in the Stick's own chat: a button for each way to connect, "Go on without it" and "Not now". One open card per Stick, person and need.
3. The Sticks app opens that app's own sign-in from the button. Pulsar keeps the connection; the engine and the Stick never see a password or a token.
4. The card closes when Pulsar says that the app is connected, wherever the person did it. The app tells the engine to look at once (`POST /internal/connect-card/look`, as the person); a pass looks every minute as well. The Stick then carries on by itself with what was asked.
5. "Go on without it" starts the Stick again: it writes the whole email in the chat, to copy. That answer and "Not now" hold for a day in that chat; a routine shows the same card at most once a week.

## Which apps get a button

Only those the Sticks app can sign in to: Gmail, Microsoft 365, any other mailbox, Google Calendar, Google Drive, QuickBooks, Xero, Sage and GitHub, when the plan has them and no other app took their job. Gmail, the other mailbox, Sage and GitHub are taken as set up; the others are offered only when Pulsar's status answers `sign_in_ready: true` (core `plugin_connections.py`), so a button never ends in "not set up yet". For anything else the Stick says in one line what is missing.

## The app

The card's `detail` is JSON: `{"connect_app": {"need": "mailbox", "name": "", "apps": ["gmail", "email"]}}`. An app that doesn't know it shows the card's words and buttons; pressing Connect there answers with where to find it, and connects nothing.
