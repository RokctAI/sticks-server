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

## NOT built: waits for the v0.13.0 run hooks (upstream code is not in this repo)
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

## Design proposal: where credits live (for Ray; NOT built, 2026-12-01)

Today core has no Sticks credits at all: no balance, no low threshold, no plan credits, no renewal date. It has token
usage and limits (`core/pulsar/pulsar/tenant_lifecycle_v16.py:194-232`, `hub_quota.py:105-140`) and the hub's
`next_billing_date` (`hub_status.py:89`, access control). Pulsar's socket (`engine_socket.py`) now answers
`/credits/balance` with `service_unavailable` until this is decided, and the engine keeps its own state meanwhile.

Proposal:
1. **Where credits live: the hub (control plane) holds the account, Pulsar holds the tenant's running balance.** A
   plan grants `credits_micros` per cycle (Hub Status already carries plan fields; add `credits_micros_per_cycle`). Pulsar
   keeps one `Credit Balance` row per tenant (`balance_micros`, `cycle_start`, `renews_at`) and a `Credit Block` row per
   run (reserve, extend, settle are rows, idempotent on `run`), so a restart loses nothing.
2. **Low threshold: 20 percent of the cycle grant left** (the same figure the engine already uses to extend a block,
   `EXTEND_BELOW = 0.2`, `pulsar-credits.ts:12`), configurable per plan. `low` is true while 0 < balance <= threshold.
3. **renews_at source: the hub's `next_billing_date`** (`hub_status.py:89`), which `last_known` already stores
   (trial: `trial_ends_on`). On renewal the hub reply moves `cycle_start`, resets `balance_micros` to the grant, and
   Pulsar posts `/internal/credits/renewed` to the engine (the route exists, `engine.ts:221`).
4. **Routes to build in Pulsar once agreed:** `/credits/reserve`, `/extend`, `/settle`, `/balance` per
   `docs/pulsar-engine-interface.md:99-112`; `balance` answers `{ok: true, balance_micros, low, renews_at}`.
5. **Per-Stick daily cap** (`stick_daily_cap`): a `Credit Day` row per Stick per day, checked in `reserve`.
Open for Ray: the plan grants (how many credits per plan), whether unused credits roll over, and whether `low` should
also depend on the day's burn rate.
