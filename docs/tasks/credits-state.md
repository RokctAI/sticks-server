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

## Built (2026-12-01)
- `creditsView()` (pulsar-credits.ts): `GET /internal/credits` now also asks Pulsar `/credits/balance` and answers
  `{state: "ok" | "out" | "back" | "low", renews_at?}`. `low` shows only when nothing is paused. If Pulsar does not
  answer, the old state is sent unchanged. Pulsar's side of `/credits/balance` is the contract in
  docs/pulsar-engine-interface.md; it is NOT built in core yet (core has no `/credits/*` routes at all).

## Built (2026-12-01, end-of-day summary)
- Patch 0017 exposes `memoryProviders` on AppHandles; engine.ts binds upstream's `compactHistory` into
  `engineEndOfDayDeps({compact})`, and core `/engram/remember` exists (core#1803), so the daily summary now runs end to end.
  The low trigger (item 3 below) is still to do.

## Built (2026-12-01, run hooks)
- Patch 0018 adds `sticksCallObservers` in upstream run-model.ts; `credits-run-hook.ts` answers with an observer that
  reserves on a chat run's first model call, extends and records usage per call, and settles in `runFinishedHooks`.
- A refusal throws `CreditsRefused` (its message is the friendly text). When that run finishes, the pause is recorded
  with the run's chat (`run_id, thread_id, space_id, user_id`).
- `/internal/credits/renewed` wakes each paused Stick with a follow-up run in that chat ("Credits have renewed. Carry on
  where you stopped."). A pause recorded before this change has no chat and stays until the Continue tap.
- The refusal is final (patch 0018: `isTerminalModelSetupError` sees `sticksTerminal`, so no backup model) and its
  friendly text is the run's visible summary (`sticksRunErrors` in run-error.ts), proven in credits-run-hook.test.ts.

## Built (2026-12-01, low trigger)
- `credits-low.ts`: after each chat run finishes, the engine asks `/credits/balance` of the business whose credits the run
  used; when `low` and that business has no `sticks_credit_low_org` marker, it sets it and summarises that business's chats
  of today. `/internal/credits/renewed` clears the marker of the business it names (all of them without one: a bundled engine).
- Until 2026-12-26 the shared engine asked without naming a business, so it was never low, and one marker stood for all
  (agent queue item 956). The chats keep their messages: the summary is only written away.
- A summary of a chat ("compaction", this one, the daily one, and upstream's own for a chat of 100 messages or more) is no
  run, so `credits-run-hook.ts` lets it through without reserving. Before that the shared engine refused every one of them.
- Order: core's hub update that keeps `/engram/remember` where no request can read it goes live before this does.
- A summary goes with its chat (`chat-memory-forget.ts`, agent queue item 1019).

## Built (2026-12-25, a Stick looks the credits up)

Ray, 2026-12-24: "Sticks should be able to check it currently get nudged I think". `credits-look.ts`, patch 0106.

- `check_credits` (every Stick): credits left, percent used, renewal date, the Stick's own day (`day-limit.ts`), its share
  when it is assigned to a person, and with `steps` whether that much work fits. A step costs what a model call of the
  business cost on average in the last 30 days, or one credit with fewer than 20 calls. "Fits" leaves out what is kept for the
  wrap-up (the last 10%, or two of the business's big runs). It is an estimate, so the Stick says "may not fit".
- No model turn for the look-up: a run note (patch 0075) carries the figures when the person asks about credits, names a
  number of items that may not fit, or the credits are low. Otherwise a run gets no note, and Pulsar is asked at most once in
  five minutes for a space. A Pulsar that is slow (1.5 seconds) means no note.
- A big job's question (`tool-facts.ts`) says when the credits may not cover it.
- Reads only. Nothing is reserved, charged, paused or answered, and how credits are counted did not change.
- Who gets figures: a run somebody of the business asked for (`asker.ts`). A run with nobody behind it is told only whether to
  start big work. A run that answers an outsider in a chat app does not get the tool.
- "No limit": the hub's own Sticks, and a business whose plan sets no number (Pulsar answers `service_unavailable`).
- With no credits left a run is still refused before the model is called, so the person reads the fixed text and the app's card
  with the renewal date; a Stick cannot answer then.

## Was: waits for the v0.13.0 run hooks (items 1-2 now built above)
1. Call `onCreditsRefused()` where a text-chat run reserves credits (`RunCredits.start`) and post the returned text in
   the chat as the Stick. `RunCredits` is not used by any text-chat code in this repo, so there is nothing to hook
   until the repin brings the run hooks. Until then nothing records a pause from text chat, so the state stays `ok`.
2. Wake the paused Sticks in the `resumeAfterRenewal` callback (engine.ts still throws). The pause row only keeps
   `bot_id`; waking needs the refused run's thread, which the run hook has and this repo does not.
3. (Ray, 2026-12-01) When credits go `low`, run the end-of-day summary into Engram early for the active chats, once per
   low event, so nothing is lost when the limit hits. Do not build a new handoff. The end-of-day summary itself is not
   working yet: the summary step always throws (end-of-day-wiring.ts:29-33) and core has no `/engram/remember`
   (end-of-day-adapters.ts:67-82). Order: core `/engram/remember`, then connect the summary step, then the low trigger
   (a `sticks_credit_low` marker row so it fires once per low event, cleared on renewal).

## Design (DECIDED 2026-12-01, Ray, event 9eae80b6-cf63-4266-8c31-9e7efb244c9b) and what is built

- One credit wallet per tenant, in Pulsar (core `pulsar/pulsar/credits_wallet.py`), shared by every Stick: no per-Stick
  daily cap (Ray 2026-12-01), so `stick_daily_cap` is never answered.
- The plan sets the per-cycle grant, as a SETTING (site config `credits_per_cycle`, or `hub_settings.limits.credits_per_cycle`;
  no amounts are built in). With none set the wallet is off: Pulsar answers `/credits/balance` with `service_unavailable`
  and lets runs through unmetered, so a tenant is never locked out.
- Unused grant resets at the billing date (no rollover); the cycle ends at the hub's `next_billing_date` (`trial_ends_on`
  while trialing), which is also `renews_at`. Warning (`low`) at 20% of the grant left (`credits_low_percent`).
- Almost everything costs credits: AI runs at real cost (`reserve` / `extend` / `settle`, in blocks of `credits_block`
  credits, default 50), other actions at small fixed prices (`/credits/charge {ref, micros}`, idempotent on ref).
  Basic hands-on actions (view, edit, save own data) never call in and are free.
- Paid top-up packs (`credits_wallet.top_up`) are a separate pool spent after the grant. ASSUMPTION to confirm with Ray:
  they do not reset at the billing date (they were paid for), unlike the plan grant.
- Built in core (this session): the wallet rows (`Credit Wallet`, `Credit Run`, `Credit Charge`), cycle reset, top-up
  function, and the socket routes `/credits/balance|reserve|extend|settle|charge`. The engine side already calls
  reserve/extend/settle (`pulsar-credits.ts:130-187`) and `creditsView` (`:276`), so nothing changes here.
- NOT built: the paid top-up purchase flow (who calls `top_up` after a payment), the fixed prices per action (no action
  calls `/credits/charge` yet), plan grant amounts (settings, for Ray), and the run hooks above.

## Built (2026-12-27, AI work that no credit is taken for is counted)
Agent queue item 753. Picking the model on Auto, the second look, the summary of a sign-up's chat and new names for Sticks go
straight to the gateway; summaries of chats go through the engine without credits. The platform pays for all five.
- `uncharged-calls.ts` keeps one row an hour for each kind, model and business: how many, tokens, cost. No words, people, Sticks
  or chats. Summaries of chats are read from upstream's own `usage_records`.
- `GET /internal/home` gives the platform's owner the sums (`platform.not_charged`), and `claude_spent_usd` holds them, so what is
  left of the typed Anthropic balance is no longer shown too high. Nobody is charged, asked or stopped by it.
- A question that got no answer isn't counted, though the model may have cost something by then.
- Summaries of chats run on the cheapest Auto model (patch 0135), also when the Stick is set to a dearer one; a model somebody
  connected themselves stays.
