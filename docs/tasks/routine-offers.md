# Regular work a Stick offers when an app is connected (queue item 298)

Ray 2026-12-21 ("Yes" to the idea): right after the owner connects an app, each Stick whose role can use it offers one or two recurring jobs. Nothing is scheduled before the owner's yes.

## How (`overlay/apps/sticks-engine/src/routine-offers.ts`)

1. Every 5 minutes the engine asks Pulsar, with the lead Stick's account, which plugin apps each owner of the business has connected (`api.connectors.<id>.status`) and keeps the answer in `sticks_app_connections`, one row per owner and app. The first look at an owner only writes down what is there; a space under a day old is the exception.
2. When an app turns connected, up to three Sticks whose role suits it (`SUITS`) are asked once for an offer; when no role suits it, the chief of staff is. The platform's own Sticks and Sticks assigned to a person are not asked. The same app is asked about again after 30 days at the earliest. Each ask is one model turn.
3. The Stick writes `- name | when | what` lines to its memory note `routine-offer-<app>-<owner>.md`. Every minute plain code turns a note into one open card (`sticks_routine_offers`), at most two jobs, each moved inside the Stick's working hours. A line that does not read, or is too long to show whole, is left out.
4. The app shows the card in that Stick's chat, to the owner whose app it is and nobody else: `GET /internal/routine-offers?bot=ID` → `{offer: {id, botId, app, label, jobs: [{name, days, time, what}], at} | null}`.
5. Only that owner answers: `POST /internal/routine-offers/answer {id, decision: "start", jobs: [0, 1]}` makes a routine for each listed position; `{id, decision: "not_now"}` drops the card. Disconnecting the app takes an open card away.

The words on the card are the routine's instructions, so the owner says yes to exactly what will run. That yes covers doing the work on time; sending, paying, signing and deleting still ask.

## Whose apps such a routine opens (item 827)

A Stick made at sign-up runs under a stand-in, whom Pulsar doesn't know: it has no apps, and neither has a routine made in its name. So the routine is the Stick's own, and `sticks_offered_routines` (`routine-offers-tables.ts`) says beside it which owner pressed Start and the words they said yes to. A run of that routine opens that owner's apps (`callerFor` in `mailbox-check.ts`), as long as they own the business and the routine still says those words. Anybody who may talk to the Stick can have a routine reworded; then it opens nobody's apps by that yes. The table goes along with a docker move.

With several owners the Stick is told by name whose app was connected, each owner gets a card of their own, and two of them can say yes to the same job.

## Also fixed here

The engine asked Pulsar about Gmail (for the inbox watch and Waiting on replies) and ran routine watches with the engine's user id instead of the person's sign-in email. Pulsar refuses an id that is not one of the Stick's people, so in a business those routines never started. They now send the name Pulsar knows the person by, as Stick runs do (`asker.ts`, patch 0087).

## Not yet

- An owner who rewords such a routine themselves loses its apps too: the Stick then says that the app isn't connected.
- Item 293 (a new Stick proposes its weekly routine) can use the same note, card and answer.
- Item 290 (one approval queue) should list open rows of `sticks_routine_offers`.
