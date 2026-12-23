# Goal loop: Sticks keep going until the work is done (Ray 11-11)

Ray: "completion loop, not another model–tool loop … Kilo's /goal system".

Keep-going (`keep-going.ts`, from #72) decided whether a Stick should continue, but nothing in the engine called it, so it never ran. Now:

- Upstream tells the engine each finalized run (patch 0006, `runFinishedHooks`).
- `keep-going-wiring.ts` reads what the Stick still has open: its tickets (todo, doing), its open scratchpad items, and the chat's **goal** if one is set. Message text is read through upstream's Prisma client, which decrypts it.
- keep-going decides as before (stops when the Stick asks the owner something, the owner wrote, a cap is reached, or nothing changes after 3 tries).
- To continue, one follow-up run is written at once as queued with `wakeAt` at the end of the gap (a task plus a queued `follow_up` run, as upstream does for a group handoff), so `GET /internal/idle` reports it as `next_wake_at` and a sleep, restart or move cannot lose it; a timer starts it on time. Nothing is written while the docker is draining, and a timer firing during a drain leaves the run for the boot pass on the docker that comes back.
- A Stick off duty or outside its working hours (`duty.ts`) is not pushed on.
- A helper that ends is never pushed on (agent queue item 794). Its result comes back to the Stick's own chat as a run, and that run is the one keep-going looks at. Before, the push went to the helper's own chat, which no list shows: the Stick did its open work there, unseen, and its own chat got no push. The number check (`number-guard.ts`) leaves a helper's chat alone too.

## The goal

- Built-in plugin **goal**: `set_goal {thread_id, goal}` when the owner gives the Stick something to finish, and `complete_goal {thread_id, note}` only when it is really done, with what shows it.
- `GET /internal/goal?thread=ID` → `{goal: {goal, done, note} | null}` for the app. `POST /internal/goal` and `/internal/goal/done` as above.
- Engine secret, or a session of a member of the chat's organization.
- An unfinished goal counts as open work, so the Stick keeps going toward it, within the same caps (pushes a day, the day limit below, no-progress stop).

Settings: `keep_going` in `POST /internal/settings` (enabled, max_no_progress, max_per_day, gap_seconds).

## The day limit (agent queue item 754)

A Stick that keeps working by itself may use 5 US dollars of AI (500 credits) a day. `day-limit.ts`.

- Until engine v1.24.0 this never counted: `spendToday` was always 0, and `policyFrom` set the limit to endless because it leaned on a daily cap in Pulsar that Ray took out on 2026-12-01 ("unlimited Sticks share one plate"). This is not that cap: nothing a person asks for is refused, only the Stick's own keep-going stops.
- What counts: every model call of the Stick and its helpers in `usage_records` since midnight on the business's clock (its working hours' time zone, else the Stick's own hours, else Pulsar's, else `STICKS_TIMEZONE`, else South Africa's). Calls are counted by their own time, so a job that crosses midnight is split. A call without a price counts as one credit. The count of pushes a day (`max_per_day`) now follows the same clock.
- At the limit, with work left: one card in the Stick's own chat, with no model turn: "I've used about 510 credits today. Should I go on?", and under it in the same message "I've stopped for now. Still to do: ... If you say yes, I can use about 500 more." The question alone fits the card's two lines in the app and in the phone's widget, so nothing of it is cut off Buttons: Go on, Stop for now. `sticks_day_stops` keeps one row for each time.
- Go on (the button, or a short yes such as "go on" typed later that day) gives the same amount again from that moment, and starts the count of pushes again. Without it the Stick does what people ask and is not pushed on until the next day. Nothing wakes it the next day by itself: the next run in its chat does.
- The other limit asks too (agent queue item 793): after `max_per_day` pushes (20) the same card says "I've carried on by myself 20 times today. Should I go on?", with what it used and when it asks again under it. Until then it stopped without a word. Both limits share one row for a stretch, so whichever comes first asks and the other never asks again for it; Go on starts both counts again. With `max_per_day` 0 (pushes switched off) nobody is asked. The 20 comes from the build brief (task 14), as a brake on a runaway; no ruling of Ray's names it.
- Not asked about: a Stick whose open work hasn't changed after 3 pushes (`max_no_progress`). It stops, and says nothing.
- A run of its own (trigger `follow_up`) that passes the limit half-way is told after its tools to finish its step and stop, and told again every 5 minutes. It is not cut off. The figure is looked up at most once a minute, so it can go a little over.
- For every Stick, the hub's own too. There is no limit for a business as a whole.
