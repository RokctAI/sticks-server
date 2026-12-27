# The model gateway: the contract (spec 4.4, 8.3; brief task 13)

The model gateway is a separate service. It is a pass-through: it speaks each provider's own API,
unchanged, under one path prefix per provider. It holds the provider keys. The tenant holds only its own
gateway key.

## Paths

`${STICKS_GATEWAY_URL}/<provider>/<the provider's own path>`

Examples:
- `${STICKS_GATEWAY_URL}/anthropic/v1/messages`
- `${STICKS_GATEWAY_URL}/openai/v1/chat/completions`
- `${STICKS_GATEWAY_URL}/openai/v1/audio/speech`

The engine sets each provider SDK's base URL to `${STICKS_GATEWAY_URL}/<provider>`. The SDK then adds
its own paths, so the gateway sees exactly the paths the provider's API defines.

## Authentication

The engine reads the gateway key from `/run/secrets/gateway_key` at each request (patch 0005, `gatewayAuth`).
It passes that key as the provider's API key option, so pi-ai sends it in the header that provider uses
(for example `x-api-key` for anthropic, `Authorization: Bearer` for openai). The gateway receives the same
header a provider would. No key is read from the environment, and a missing secret file means the provider
is not configured, so nothing is sent.

The header per provider is pi-ai's choice, not a table in this repository. Confirming that the gateway
accepts each provider's header is part of the gateway's own contract.

The engine never reads a provider key from its environment. At startup it refuses to run if any variable
whose name ends in `_API_KEY` is set to a non-empty value (`PROVIDER_KEY_ENV_PATTERN` in
`overlay/apps/sticks-engine/src/gateway.ts`). The rule is the name pattern, so a provider added later is
covered without a list change.

## Streaming

Streaming is the provider's own. The gateway passes the provider's stream through unchanged; it does not
rewrite the events.

## Errors

| Status | Meaning |
|---|---|
| 401 | The gateway key is unknown or revoked. Revocation takes effect within the key-check cache (60 s). |
| 402 | The tenant is over its spend ceiling. The gateway counts spend itself between hub checks. |

Other statuses are the provider's own, passed through.

## Not in this contract

- The gateway's internal checks with the hub (key check, balance check, caches, grace period). That is the
  gateway's own design (spec 4.4) and not the engine's.
- Wiring the engine's model catalogue to the gateway: built as patch 0005 (upstream's
  `packages/adapters/src/pi-runtime-models.ts`). Each provider's models and base URL point at
  `${STICKS_GATEWAY_URL}/<provider>`, and each provider's key is the gateway key (see Authentication).
  Settled from `@earendil-works/pi-ai@1.5.0` (the package named in upstream's `pnpm-lock.yaml`; its
  `dist/types.d.ts` on unpkg): a model has a `baseUrl`, and a provider's auth can resolve an API key.
  The routing is checked by CI's Engine typecheck and build. It has no unit test, because it is inlined in
  upstream's file (upstream's adapters package cannot import from `apps/`).
- Speech providers' base URL wiring (**BLOCKED**, same reason).
- The own-model-keys refusal: not built (an undecided proposal, spec 13).

## Auto model router (STICKS_AUTO_MODELS)

Auto is a router, not a fixed model (Ray, 2026-12-06). Set `STICKS_AUTO_MODELS` to a comma-separated list of
`provider/model-id`, cheapest first. When a run starts on the first (cheapest) model and the Stick has no model
picked by hand, that model gets the user's latest task and answers with one family name (no version). The engine
maps the family to the full id and runs the turn on it, once per task. Off unless two or more models are listed and
`STICKS_GATEWAY_URL` is set. Any failure stays on the cheapest model. The app keeps showing "Auto".

A run starts on the cheapest model only with `STICKS_AUTO_START=cheapest` (patch 0140, 2026-12-27). Without it, and with
no `PI_DEFAULT_MODEL`, Auto runs every task on the provider's own default (Sonnet for Anthropic) and the router is never
asked. Found when a picked model turned out not to run either; that is mended without a setting. Switching the start on
makes the Sticks on Auto cheaper and changes how they answer, so it waits for the owner's word.

## Chiefs of staff on Everyday (STICKS_CHIEFS_ON_EVERYDAY)

Every chief of staff works on Everyday, the second of `STICKS_AUTO_MODELS`, not on Auto (Ray 2026-12-27; chief-model.ts):
the senior one in the hub, the one a sign-up leaves and one an owner hired, new and existing. It is given once ever and
noted in `sticks_chief_models`, so what a person picks afterwards stays, Auto too. A chief with a model of its own keeps
it, and where the owner connected a model of their own the chief goes on with that. Values: `hub` (when unset) gives it
in the platform's own organization only, which pays no credits; `hub,juvo` adds businesses by their tenant name; `all`
in every business; `off` in none. By estimate a small business's chief uses about 900 credits a month on Everyday and
160 on Auto as it starts on the cheapest model, so `all` waits for the owner's word.

## Second look before risky steps (queue item 60, 2026-12-18)

Before a Stick runs a step that cannot be undone (`irreversible` in tool-facts.ts: send an email, unsubscribe, submit
a tender or a Pulsar document) or that moves money (a create, update or submit in Pulsar's Accounts area, an invoice
in QuickBooks, Sage or Xero), the first model in `STICKS_AUTO_MODELS` is asked one short question through the gateway
(40 tokens back): does this step do what the person asked? A "no" holds the step and tells the Stick to ask the
person; the same step is held again with no model call until the person writes. A failed or unclear check lets the
step run, so the confirm rules are the only gate when the gateway is down. `STICKS_SECOND_LOOK=off` switches it off;
with no gateway or no Auto models it is off. Every way out gets the same look (queue item 1155, 2026-12-27): another
mailbox, Gmail, Outlook, the Stick's own address, an event with guests, Slack, WhatsApp, a comment or merge on GitHub,
a phone call. Tools the engine doesn't answer come by it through patch 0136, and a step of an app of another maker is
known by its name. A new tool of a connected app that writes counts as irreversible until it has a line in
tool-facts.ts, and a test asks for that line. Clicking Send on a web page is not a tool of its own and gets no look.
After a hard step (a held step, a write Pulsar refused or saved differently) the run's next model call thinks at
"high" instead of moving to a bigger model (patch 0074). Both go to `sticks_harness_events` as `second_look`
(detail.verdict) and `think_harder` (shadow when the model does not think or already thinks harder).

## Learning from runs (queue item 58, 2026-12-18)

When a person's run ends, the engine judges it (run-examples.ts). A run that finished, used tools, had no failed
step, no number guard and no held second look, and answered, is kept as an example in `sticks_run_examples`; a run
where Pulsar refused a write or saved it differently, or the Stick gave up (`tool_failure`, `unverified_write`,
`would_escalate` in `sticks_harness_events`), is kept as an eval case in `sticks_eval_cases`. Both tables hold only
ids, role names, tool names and the field names sent, never the words: the request and the answer are read from
the messages when needed, so a deleted message takes its example with it. Before a model call, up to two examples
of the same person in the same business, from the same Stick or a Stick with the same role, whose request shares
words with the new one, go at the end of the run's instructions (patch 0075) with the steps that worked; only
runs on the small model profile get them (see the per-model profile below). A
thumbs-down on the reply drops its example; a thumbs-up ranks it higher. A routine's run is never kept. Each person
keeps their newest 200. `STICKS_RUN_EXAMPLES=off` stops the examples going into prompts (they are still kept).
`GET /internal/harness/eval-cases?days=30&limit=200&role=` (engine secret only) gives the eval cases in the
`roles/evals` shape; save it to a file on the server and set `ROLE_EVAL_LEARNED` to run them with the role evals.
They hold real requests, so the file never goes into this repo.

## Per-model profile (queue item 61, 2026-12-18)

The tools, Pulsar's validation and read-back, tool facts, the job OK and the confirm rules are the same for every
model. The small-model compensations follow the model the chat's newest run is on (`model-profile.ts`):

| Profile | Fix-it tries before "stop and ask" | Thinking after a hard step | Second look on |
|---|---|---|---|
| small (Haiku, mini, nano, flash, lite, and any unknown model) | 2 | high | money and irreversible steps |
| large (Sonnet, Opus, GPT-5) | 3 | no change | money steps only |

`STICKS_MODEL_PROFILES` changes the pick: comma-separated `part-of-model-id=small|large` (for example
`sonnet=small` to keep Sonnet on tight rails). Its entries are checked before the built-in ones; a bad entry is
skipped and logged. `tool_failure`, `would_escalate` and `second_look` events carry `detail.profile`.

Step size and prompt length are part of the profile too (patch 0079, 2026-12-19). Both are unset in both profiles,
so every run keeps today's limits: no wrap-up point of its own (only the server-wide `MAX_TOOL_CALLS_PER_TURN` fuse)
and the model's whole window. `STICKS_MODEL_PROFILE_LIMITS` sets them per profile: comma-separated
`small|large.steps=N` (tool calls in one turn before the Stick is told to finish with what it has, at least 5) and
`small|large.prompt=N` (input tokens each model call stays under, at least 16000), for example
`small.steps=40,small.prompt=64000`. A limit only tightens a run: a helper run keeps its own when that is lower, and
no steps value lets a run past `MAX_TOOL_CALLS_PER_TURN`, so a large profile gets more steps only if that fuse is
raised too. A bad entry is skipped and logged.

## "I'm stuck" card (queue item 62, 2026-12-18)

When a Stick runs out of fix-it tries on one step (Pulsar refused the write each time, or saved it differently
each time on read-back), the engine posts a card in that chat for the person whose run got stuck
(`stuck-cards.ts`, store in `stuck-card-store.ts`). The card is an ask block with a `stuck` part (patch 0076):
what the Stick tried, where it stopped (Pulsar's own reason), and what it needs. Where Pulsar named the values it
would take, up to three of them are buttons ("Use X"), closest match first; the person can also type an answer
or press "Leave it". The card is posted with no model turn, like the tender asks, and the Stick is told the card
is up and to stop and wait. One card per Stick, chat and tool stays open for 30 minutes, so a repeat does not post
a second one. An answer clears the tries for that step and starts the Stick again with the answer in its prompt;
"Leave it" starts nothing. Cards are kept in `sticks_stuck_cards` (ids, tool, step words, field and the offered
values only). The `would_escalate` event is still written as before.

## Live steps in the chat (Ray 2026-12-18)

A Stick can show the person the steps of the work under way with the built-in `show_steps` tool (patch 0077):
the whole list each time, each step `todo`, `doing` (one at most) or `done`, up to 12 steps. The engine appends a
`thread.meta` event `{ sticksSteps: [{ text, state }] }` with the run's id, and `threads/subscribe` sends it to the
app. The app shows the newest list under the working line while the run works and drops it when the run ends.
Nothing is saved for the model, and the call is never a step of the reply. See `docs/tasks/stick-steps.md`.

## Hub builder key (Ray 2026-12-06)

Sticks that improve Sticks run on the hub, in a separate engine started with `STICKS_BUILDER=1`. That
engine spends only `/run/secrets/builder_gateway_key`, a second, optional gateway key that only the hub
holds; it never falls back to `gateway_key`. With no builder key the builder engine refuses to start, so
building is off and the platform key is untouched. Every other engine refuses to start if
`builder_gateway_key` is in its secrets folder, so the key cannot reach a tenant
(`checkBuilderKey` in `overlay/apps/sticks-engine/src/gateway.ts`; patch 0005 picks the file by the same rule).


## Backup models (patch 0046, 2026-12-11)

`STICKS_BACKUP_MODELS` (same spelling as `STICKS_AUTO_MODELS`, comma separated) lists the models a run moves to when its main model fails (overloaded, down). The running model is skipped. A switch loses that conversation's prompt cache, so the next call costs more. A run whose model was picked by hand keeps it (upstream rule).

Order (Ray 2026-12-11): the other Claude models first, for when one model is overloaded, then Groq (`groq/openai/gpt-oss-120b`) last, for a full Anthropic outage. Providers named here are hosted by the gateway (the hub's wallet pays); the gateway holds the Groq key (occultation `GROQ_API_KEY`, copied to the gateway only), never the engine. With no Groq key the gateway answers 503 at `/groq/` and that backup is skipped.
