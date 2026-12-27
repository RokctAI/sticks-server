# Working hours and off duty for Sticks (Ray 11-09)

Ray: working hours, "off duty when told not to work", resting states.

## What a Stick does

- **Working hours**: weekly hours in a time zone, per day a list of `["HH:MM","HH:MM"]`. A day not listed is a rest day. No hours set means always working.
- **Off duty**: the owner tells the Stick to stop. It goes off duty until told to come back, or until a time.
- Off duty or outside hours, the Stick starts no work by itself: its routines skip that occurrence (the schedule is kept, as upstream does for a deactivated owner). People writing to it still get an answer.

## How

- Upstream patch `0006-run-finished-hooks-and-routine-gates.patch` adds two small registries: `routineGates` (asked before a routine occurrence runs) and `runFinishedHooks` (told after a run is finalized; used next by keep-going and the goal loop).
- `duty.ts` stores `sticks_duty(bot_id, hours, off_until, off_reason)`; "until told" is stored as 9999-12-31.
- Built-in plugin **duty** (`set_duty`), seeded when `STICKS_ENGINE_URL` is https. The Stick calls it when the owner says stop, come back, or sets hours.
- `GET /internal/duty?stick=ID` (or `?thread=ID`) → `{stick, hours, on_duty, state: working|off_duty|resting, reason, until}`. Caller: the Sticks app, to show the Stick resting.
- `POST /internal/duty` with `stick_id` or `thread_id` and one of `{off:{until?, reason?}}`, `{on:true}`, `{hours}` or `{hours:null}`.
- Both need the engine secret or a session of a member of the Stick's own organization, so one tenant can never read or change another tenant's Stick.

## Company hours (Ray 2026-12-20)

Ray: "Other sticks have to get working hours from company working hours"; "some sticks come set like in cortex but in normal tenants it's fine".

- A business keeps its working hours once: `sticks_company_hours(org_id, hours, source)`, source `owner` or `default`.
- A Stick with no hours of its own follows them. Its own hours, or `always_on`, always win, and nothing writes over them.
- Not following them (stay on duty unless told otherwise): the chief of staff (its brief and Monday review run before the day starts, and it answers the owner any time), the platform's own Sticks (spawn keys `sticks-...` and `lesson-host:...`: onboarding, hub lead, senior chief of staff, reliability engineer, market watch, owner's PA, boards) and every Stick in the hub team's space.
- When a business finishes onboarding, the chief of staff takes over and the business gets Monday to Friday 08:00 to 17:00 in its time zone (Pulsar's, else `STICKS_TIMEZONE`, else Africa/Johannesburg), only if it has no hours yet. The chief of staff asks the owner once in its first chat and saves the answer with `set_duty` `company_hours`.
- Businesses that already exist are unchanged: no company hours means their Sticks stay always on, until the owner or the chief of staff sets hours.
- A Stick that comes set up (a preset team such as Cortex's) gets its own hours or `always_on` when it is made, so the company's hours never apply to it.
- `set_duty`: `hours` (own), `hours:null` (follow the company), `always_on:true`, `company_hours` (chief of staff only; patch 0084).
- `GET /internal/duty` also answers `hours_from` (`own`, `company`, `always`, `none`) and `company_hours`.
- `GET /internal/company/hours` (any member) and `POST /internal/company/hours {hours | null}` (owner or admin): the app's read and edit.
- Meetings (rhythm.ts) use the chief of staff's own hours, else the company's, else 08:00 to 17:00.

## The morning brief at the weekend (Ray 2026-12-27)

Ray: "Yes, weekends too"; "Maybe ask if I need morning brief this weekend. If I don't answer you give me anyway. Could ask friday".

- The morning brief comes every day at 07:30 in the business's own time zone. Hours don't stop it, also when an ordinary Stick leads the business. Nothing else of that Stick starts outside its hours. A Stick its owner put off duty gives no brief. A brief for the shareholders stays on weekdays.
- Right after the Friday report (after Friday's brief where there is no report) the Stick that gives the brief asks on the usual question card whether the owner wants it that weekend (weekend-brief.ts). No model runs for the question. No answer means it comes, and the card closes when Saturday's brief is due.
- A no in the chat, in any words: the Stick calls `set_duty` with `weekend_brief` (`send`, `skip`, `skip_saturday`, `skip_sunday`; patch 0138). `POST /internal/duty` takes the same field.
- The answer is kept for that one weekend (`sticks_weekend_brief`). The routine itself is never changed by it.

## Whose clock regular work runs on (Ray 2026-12-27)

Work the engine gives (brief, Friday report, Monday review, meetings, Waiting on replies, work started from an offer card) runs in the business's time zone: its company hours', else the Stick's own hours', else Pulsar's, else `STICKS_TIMEZONE`, else Africa/Johannesburg (`clockOf` in day-limit.ts). It moves along when the business's zone changes. A time, day or zone that somebody picked stays (given-routines.ts writes down what the engine set last).

## Overtime (Ray 2026-12-20)

Ray: Sticks given working hours refused jobs given after them; "Can't we give them overtime?" (overtime.ts).

- Work a person gives a Stick after hours (in the app, on a messaging app, or from another Stick such as its manager) is approved overtime: the Stick does it, and keep-going carries it on while the last ask in that chat is under the overtime limit old.
- Work still running when the day ends is finished, up to the limit after closing.
- Past the limit the Stick is told once to ask whoever gave it the work whether to keep going, and it waits. A yes is a new ask in the chat, which starts the limit again.
- The limit is 2 hours unless the business sets `overtime_minutes` (0 to 720) through `POST /internal/company/hours`.
- Every stretch is written down in `sticks_overtime` (Stick, chat, why, from, to, whether it asked). `GET /internal/overtime?stick=ID` for one Stick, `GET /internal/overtime` for every Stick of the owner's business.
- Unchanged: routines that were only scheduled still skip outside hours, and a Stick put off duty by the owner gets no overtime.

## Not yet

- Keep-going now runs through `runFinishedHooks` and respects duty (see goal-loop.md).
- The app's resting look and a company hours picker (Sticks app; queue).
