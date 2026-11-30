# Credits state for the app (Ray, 2026-11-30)

What the app shows: a strip on top of the nav, a chat card when credits are out, and after the reset a
"Carry on where we stopped" button that tells the Stick to continue.

## Built here (overlay/apps/sticks-engine/src/pulsar-credits.ts, engine.ts)
- `GET /internal/credits` (signed-in, not a guest) -> `{state: "ok" | "out" | "back"}`.
  - `out`: a Stick stopped for credits and they have not renewed since (a daily cap needs a day or all renewal).
  - `back`: every recorded pause has been renewed after it was recorded.
- `POST /internal/credits/ack` (signed-in): the Continue tap. Clears the pauses once state is `back`; `{cleared}`.
- `POST /internal/credits/renewed` (engine secret, Pulsar): now records the renewal (`sticks_credit_renewals`) before
  waking Sticks.
- `onCreditsRefused()`: for the run hook; records the pause and returns the friendly text.

## NOT built: waits for Pulsar's window (v0.13.0 run hooks)
1. Call `onCreditsRefused()` where a text-chat run reserves credits (`RunCredits.start`), and post the returned text
   in the chat as the Stick. Until then nothing records a pause from text chat, so the state stays `ok`.
2. Wake the paused Sticks in the `resumeAfterRenewal` callback (engine.ts still throws).
3. A Pulsar call for the balance (`low` state) and the renewal date (`renews_at`); the app already reads both but
   the route does not send them yet.
