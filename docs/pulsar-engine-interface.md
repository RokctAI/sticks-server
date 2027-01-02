# Pulsar and the engine: the interface

What Pulsar (RokctAI/core) and the engine (this repo) agree on. Each section names the task that
settles it. Anything not yet settled is marked **BLOCKED** and is not built.

## 1. Engine token (task 9, spec 7.2 and 5.3)

Pulsar signs a short-lived token that says who the user is for this request. The engine verifies it.

**Format:** core's signed envelope (`RokctAI/core`, `pulsar/pulsar/envelope.py`, protocol version 1).

```json
{
  "v": 1,
  "sender": { "kind": "<settled by the owner>", "id": "<settled by the owner>" },
  "ts": "2026-11-15T10:00:00Z",
  "nonce": "<random, unique per sender in 10 minutes>",
  "body": { "tenant": "<tenant id>", "user": "<user id>", "role": "Sticks Member", "exp": 1789567500 },
  "sig": "<base64 ed25519 signature>"
}
```

- **Signature:** ed25519 over the UTF-8 string `v|sender.kind|sender.id|ts|nonce|sha256hex(canonical(body))`.
  Canonical JSON sorts keys at every level, with no spaces (core's `_canonical`).
- **Time:** `ts` must be within 300 seconds of the engine's clock. `exp` (epoch seconds) is five
  minutes after issue. An expired token is refused even if `ts` is fresh.
- **Replay:** a nonce is accepted once per sender in a 600-second window.
- **Body:** exactly `tenant`, `user`, `role` (a Sticks role name) and `exp`.
- **Tenant:** the token's `tenant` must be the tenant this engine serves. Otherwise it is refused.

**Errors (machine codes):** `malformed`, `bad_signature`, `stale`, `replay`, `wrong_tenant`,
`expired`, `unknown_role`.

### Public key

- File: `/run/secrets/pulsar_public_key`.
- Content: the raw 32-byte ed25519 public key, base64, as core's `generate_keypair` writes it.

### Sender and transport (settled 11-15, owner's decision)

- **Sender:** `sender.kind` = `"site"`; `sender.id` = the tenant's site host name, from the environment
  variable `STICKS_TENANT_SITE`. The engine builds the expected sender with `senderFromTenantSite`.
- **Transport:** `Authorization: Bearer <base64url of the JSON envelope>`. `envelopeFromAuthorization`
  reads it. The verifier then checks the envelope as above.

Both are in the hub-token SDK (`@rokct/hub-token`, RokctAI/users `auth/hub-token/ts`, pinned in `hub-token.pin`), with tests.

### One Pulsar site for every business (Ray 2026-12-18)

The hub and every business run on ONE Pulsar site and one database (Ray 2026-12-18: "We already agree one site for
all tenants"). Each business works at `<abbr>.usesticks.com`, with no custom domains. The engine needs no change for
this: a business is a tenant keyed by its own address, exactly as before. What Pulsar (core) must do:

- **Register each business** with `POST /internal/tenants` when it is made: `tenant` = the business's abbreviation,
  `site` = `<abbr>.usesticks.com`, `company`, and the site's one public key. Many tenants may share the key; each still
  gets its own organization and default space.
- **Sign each token for the person's own business:** `sender.id` = that business's address and `tenant` = its
  abbreviation, taken from the business the person belongs to, never from the request. A token whose `tenant` does
  not match the address that signed it is refused (`wrong_tenant`), and an address with no business is refused.
- **Answer engine calls by address:** the engine calls Pulsar with `Host: <abbr>.usesticks.com` (pulsar-site-fetch.ts),
  so Pulsar must serve every business address as the one site and read the business from the host, filtering every
  record by its owned-by field.
- **Platform administrators:** they sign in to Pulsar at `platform.usesticks.com` only, and a business's address never
  takes their token. Their engine token for a business they link also names that address (`platform_site` in the signed
  body), and the engine keeps it (`sticks_platform_caller`). Their own Pulsar calls (person-gateway.ts) then go to the
  platform address with the business in `X-Pulsar-Space`, and Pulsar runs each one as that business after checking that
  it is on their list (core `pulsar.space_calls`).
- **The platform's owner:** in Sticks Platforms, Pulsar names the platform's own administrator `Administrator` with the
  owner role, as the hub always did, although they now sign in by email. So they stay the engine user who owns the hub's
  Sticks, chats and team space. In any other business, and for any other platform administrator, the token names the
  email (core `pulsar.engine_registration`). Tested in `platform-owner-switch-db.test.ts`.

- **A business that leaves:** `POST /internal/tenants/leave` with the engine secret. `{site}` when it is switched off:
  its Sticks stop and its people are signed out, nothing is erased. `{site, keep_days}` once Pulsar has erased its rows:
  after that many days (0: now) its Sticks, chats, memories, shared app connections, people and tenant row are erased.
  The answer is `{erase_at, erased}`; 404 `{error: "unknown site"}` when the engine has no such business; 403 for the
  platform's own. It may be sent again (`tenant-leave.ts`, core `pulsar.business_leaving`).

Tested in `pulsar-front.test.ts` ("one Pulsar site for every business").

## 2. Roles (task 9)

| Sticks role (Pulsar) | Upstream role | Status |
|---|---|---|
| `Sticks Owner` | organization `owner`, space `owner` | Proposed. |
| `Sticks Admin` | organization `admin`; the space stays `owner`, since upstream's space roles are only `owner` and `member` | Proposed; the spec does not settle it. |
| `Sticks Member` | space `member` | Proposed. |
| `Sticks Guest` | space `member`, marked guest | Settled 11-20. A guest session may only read (GET, HEAD, OPTIONS); every other request answers 403. Sending chat messages is not allowed for guests in v1. |

The table is `STICKS_ROLE_MAP` in `overlay/apps/sticks-engine/src/sticks-roles.ts`. Guests are recorded in the
engine's `sticks_guest` table at sign-in.

## 3. Sign-in and closed routes (task 9, built)

- `POST /internal/pulsar/sign-in` with `Authorization: Bearer <base64url envelope>` (section 1). On success it
  creates or updates the user row (id = the Pulsar user id; email `<user>@<tenant>.sticks.invalid`, never mailed),
  sets the role in the tenant's organization and default space when first boot has created them, and opens a
  12-hour session. It answers `{ token, expiresAt }`; the app sends `token` as `Authorization: Bearer <token>`.
  A fresh Pulsar token signs in again. Errors answer 401 with the token error code, or 503 when
  `/run/secrets/pulsar_public_key` is missing.
- Every other upstream route under `/api/auth/` answers 404, except `get-session`, `sign-out` and `capabilities`.
  Password, emailed code, passkey, SSO and sign-up are therefore unreachable.
- The engine needs `STICKS_TENANT` (the tenant id in tokens) and `STICKS_TENANT_SITE` (the sender id).

### Leaving (agent queue items 403, 427 and 454, built)

Both calls need the engine secret or the docker's own caller key, and Pulsar repeats them until the engine answers 200
(core `pulsar.engine_forget`).

- `POST /internal/users/delete` with `{site, user}`: the account was deleted. The engine erases the person and the apps
  they connected. What they made stays under their old id, and the next account with that name gets an id of its own
  (`<user_prefix>/#<times>/<user>`, `sticks_former_people`).
- `POST /internal/users/leave` with `{site, user, apps}`: the person was taken off the business, or their account there is
  switched off, or their Sticks role is gone or weaker. The engine ends their sessions, open chats, place in the space,
  teach links and "Use this computer". The Sticks they made and the chats stay with the business. With `apps: true` what
  they connected goes too. A later sign-in, with the role Pulsar signs then, lets them in again.
- Neither touches another business's people, and both refuse `Administrator` of the platform's own tenant (403).

## 4. Settings from Pulsar (task 11, built)

- Push: `POST /internal/settings` with `Authorization: Bearer <engine secret>` (`/run/secrets/engine_secret`).
- Pull: at boot, `GET ${STICKS_SETTINGS_URL}` with the same bearer, when the variable is set. A failed pull keeps the stored settings.
- Body (snake_case; every field optional; unknown fields are refused with 400):

```json
{
  "settings": {
    "default_model": "openai/gpt-oss-120b",
    "approvals": "ask_writes | ask_all | never",
    "sleep_delay_seconds": 600,
    "browser_allowed": false,
    "home_quota_mb": 1024,
    "keep_going": { "enabled": true, "max_no_progress": 3, "max_per_day": 20, "gap_seconds": 60 }
  },
  "hub_settings": { "limits": { "sleep_delay_seconds": 900, "home_quota_mb": 2048, "browser_allowed": false, "keep_going_max_per_day": 20 } }
}
```

- Hub limits win: each limited number is capped, and `browser_allowed: false` in the limits turns the browser off.
- The answer is the effective settings. They are stored in the engine's `sticks_settings` table.

## 5. Credits (task 12, engine side built)

The engine calls Pulsar over the unix socket in `STICKS_PULSAR_SOCKET`. Each call is `POST` with JSON and `Authorization: Bearer <engine secret>`. Amounts are micro-dollars, and 10,000 make one credit (1 credit = 1 US cent).

| Call | Body | Answer |
|---|---|---|
| `/credits/reserve` | `{run, stick, user}` | `{ok: true, block_micros}`, or `{ok: false, reason}`. The run does not start, and the user sees the reason. |
| `/credits/extend` | `{run}` | `{ok: true, block_micros}` adds a block, or `{ok: false, reason}` stops the run with "credits exhausted". |
| `/credits/settle` | `{run, used_micros, usage}` | `{ok: true}`. Idempotent on `run`: Pulsar must accept a repeat and charge once. |
| `/credits/balance` | `{}` | `{ok: true, balance_micros, low, renews_at, used_percent?, run_on_credit?}` (`low`: true when the tenant is near the end of its credits; `renews_at`: ISO time of the next renewal), or `{ok: false, reason}`. The app reads it through `GET /internal/credits`; if Pulsar does not answer, the app simply gets no `low`, no `renews_at` and no `balance`. The engine adds `owner`: whether the signed-in person owns the business, because only the owner may buy credits. |
| `/credits/packs` | `{}` | `{ok: true, packs: [{product_id, credits}]}`: the top-up packs on sale, each a Google Play consumable product. Google Play prices them in the app. The app reads them through `GET /internal/credits/packs`. |
| `/credits/checkout` | `{product_id, save_card?}` | `{ok: true, order, checkout: {url, fields}}`: a once-off PayFast payment made by the hub. With `save_card` the hub keeps the card for later packs (card tokens stay in the hub, Ray 2026-12-04). The browser posts `fields` to `url`; afterwards the app calls `/credits/top_up` with `purchase_token = order` (`"pf:<id>"`). Packs sold on the web carry `web_price_zar` in `/credits/packs`. The app calls it through `POST /internal/credits/checkout`. |
| `/credits/top_up` | `{product_id, purchase_token, user}` | `{ok: true, added_micros, balance_micros}`, or `{ok: false, reason}`. Pulsar checks the token with Google Play, consumes it, and adds the pack to the tenant wallet. It must be idempotent on `purchase_token`, because the app retries after a dropped answer. A repeat of a claimed token answers the same `{ok: true, added_micros, balance_micros}` and adds nothing. Refusals include `unknown_pack`, `purchase_not_valid` (not paid, or not this pack) and `service_unavailable` (no hub). Top-up credits do not reset at renewal. The app calls it through `POST /internal/credits/top_up`. |
| `/credits/cards` | `{}` | `{ok: true, cards: [{card, label, default}]}`: the tenant's saved cards from the hub (handles only, never tokens). The app reads them through `GET /internal/credits/cards`. |
| `/credits/pay_card` | `{product_id, card, key, user}` | The hub charges the saved card (PayFast ad hoc), then Pulsar claims the order like `/credits/top_up`: `{ok: true, added_micros, balance_micros, order}`, or `{ok: false, reason, order?}`. `key` is one per tap, so a repeat never charges twice. `card_declined`: the card was refused. `pending`: PayFast was slow, so poll `/credits/top_up` with `order`. The app calls it through `POST /internal/credits/pay_card`. |
| `/credits/remove_card` | `{card}` | `{ok}`. The app calls it through `POST /internal/credits/remove_card`. |

**Refusal reasons** (`reason`): `tenant_credits_exhausted` (the tenant's wallet is empty), `stick_daily_cap` (the Stick's
daily cap), `plan_stopped` (the business's plan is not paid, or has ended; its Sticks wait and are woken by
`/internal/credits/renewed` when it is open again, and `GET /internal/credits` does not call it out of credits),
`service_unavailable` (our platform balance or a model provider is out; Pulsar must refuse rather than let
tenants draw on an empty platform account). The engine never shows the reason itself: the person sees a friendly
message (`friendlyCreditsMessage`) that never mentions our balance. Work done before a refusal is kept, and settle
charges only what ran.

Each model call takes its maximum cost off the block in memory, with no call to Pulsar; once it is over, what it really cost stands there instead. Below 20 percent left, the engine extends. A step goes on while anything is left, so it is finished, and settle reports what it cost. Runs are kept in `sticks_credit_runs`. At boot the engine settles every run that has no `settled_at`, so a crash before settle is still charged.

**Wrap up before the limit (Ray 2026-12-17; `credits-wrap-up.ts`).** At a run's start, at each extend and every five
minutes of a long run, the engine asks `/credits/balance` for the run's tenant (the transport routes on `run` and
leaves it out of the body). When `used_percent` reaches `STICKS_CREDITS_WRAP_UP_PERCENT` (default 90), or the balance
is less than two of the tenant's big runs (the 90th percentile of its settled runs in the last 30 days, once it has
10), the run is given one note after its next tool calls (patch 0071): finish the step, leave a short note for the
owner of where it got to, and stop. Keep-going leaves the Stick alone, its routines skip, and it is paused with
reason `credits_wrap_up` until the renewal wakes it in the same chat, from its note. `GET /internal/credits` then
says `low`, not `out`. At zero, before each extend, the engine refuses when the balance is spent and never adds more
to the block than is left, so a run stops before its next model call, never inside a step. Running on credit past
zero (the wallet's overdraft, queue item 49) is Sticks Platforms' decision per tenant, made in the hub (Ray 2026-12-17: "We
should decide we giving credit or not"): `/credits/balance` answers `run_on_credit: true` for a tenant the hub lets
run on credit. Anything else, a missing field included, is no. With it on, Sticks neither wrap up nor stop at zero,
and the wallet's overdraft caps the run as before. The wallet should give a tenant no overdraft unless the hub has
turned this on, so a run that could not read the balance cannot go over either. The hub's own Sticks (tenant `hub`, or every
Stick on an engine whose `STICKS_TENANT` is `hub`) have no limit (Ray 2026-12-17: "But hub has no limit"): they never
wrap up, never stop at zero and have no assigned share. The hub's Pulsar still meters them and alone decides.

## 5a. Storage quota (Ray, 2026-12-06; engine side built, Pulsar side RokctAI/core#1834)

| Call | Body | Answer |
|---|---|---|
| `/storage/quota` | `{}` | `{ok: true, quota_gb, warn_percent}`, or `{ok: false, reason: "no_quota"}`, from the hub settings control pushes for the tenant's plan (`storage_quota_gb`, 0.5 on Free up to 50 on Ultra; `quota_warn_percent`, default 80). |

The app reads `GET /internal/storage` (signed in): `{used_bytes, photos_bytes, files_bytes, quota_bytes, percent, warn_percent, state}` with `state` `ok`, `warn` (at or past `warn_percent`), `full` (100) or `unknown` (Pulsar did not answer: no warning shown). Used bytes are the sum of `artifacts.size` in the person's organization. Photos and files are listed and deleted with upstream's `artifacts.listSpace` and `artifacts.remove`.

## 5b. A person's home on the website (Ray, 2026-12-22; built)

`GET /internal/home` (signed in; a guest gets 401), with `?tz=<time zone>` for the days: `{waiting: {count, first},
credits: {total, days: [{date, credits}]} | null, tasks: {open, doing}}`. `first` is the question that waited longest:
`{question, site, answer_by, asked_at, message, stick: {id, name, role, color, pronouns}}`. Only a run of the person's own is
a question for them. Credits are the last 30 days: the whole business for its owner and admins, their own for anyone else, null
where runs are not metered. The platform's owner, in the platform's own business, also gets `platform: {credits,
claude_spent_usd, not_charged}`: every business's credits, with `&since=<date>` what Claude models cost since then, and the last
30 days of AI work that no credit is taken for: `{usd, percent, kinds: [{kind, calls, usd}]}`. `percent` is how much comes on top
of each hundred that the businesses' own runs cost, null before there are any. `kind` is `model_choice`, `second_look`,
`setup_summary`, `names` or `chat_summary`. `claude_spent_usd` holds that work too. Code: `home.ts`, `uncharged-calls.ts`.

`GET /internal/waiting` (signed in): `{items: [...]}`, every question that waits for the person, the oldest first. Each has what
`first` has, and `full` (the whole question), `said` (what the Stick wrote above it), `detail`, `draft` (`{kind, to, subject,
body, reply_to, files}` for an email, message, post or tender, else null), `options: [{id, label}]`, `typed` (their own words are
an answer too) and `in_app` (only the app can take the answer: a password, a code, a card or another secret).
`POST /internal/waiting/answer` with `{message, option}` or `{message, text}` sends one answer as the person: 200 `{answered:
true}`, 409 `not_waiting`, 400 `not_an_answer`, 502 `not_sent` with a `reason`. Code: `waiting.ts`.

`GET /internal/phone-notes[?since=<start of the day, ISO>]` (signed in): `{asks: [{message, stick, one_tap, long, draft, seal}], brief}`,
what a phone's notification may do with each question that waits for the person. `one_tap` is true only for an email or a
message that the notification can show whole (`draft`); everything else opens the app, and `long` says that only its length
was in the way. `brief` is `{stick, text}` for the person's morning brief, null when they have none; `text` is null until it
is there. `POST /internal/phone-notes` with `{message, yes, seal}` takes one tap: 200 `{answered: true}`, or 409 with
`not_waiting`, `changed` (the question isn't what `seal` stood for) or `open_the_app`.

`GET /internal/own-times[?until=YYYY-MM-DD&tz=Africa/Johannesburg]` (signed in): `{times, emails, may_set}`, the owner's own
minutes for an invoice, a quote and an email (null until set) and the emails the business's Sticks sent in the seven days
that end on `until`. `POST /internal/own-times` with `{invoice, quote, email}` (whole minutes, 480 at most) is the owner's;
anyone else gets 403 `owner_only`.

## 5c. A pupil asks for help in a live lesson (Ray, 2026-12-26; built)

The engine calls Pulsar, at the school's own address and with the engine secret, when a pupil asks for a person in a lesson's
chat or writes about danger (`lesson-help.ts`): `POST /lessons/help {"lesson_run_id", "student", "kind": "danger" | "person",
"said"}`. `student` is the key the lesson's sign-in gave. The answer is `{"ok": true, "mailed": true | false, "page": address}`:
kept, whether the owner's email is out, and where the owner reads it. Pulsar takes the same message twice for one. Without
`ok` the engine keeps it, sealed, and asks again every minute for a day.

## 5e. A pass to Supacharge's lessons (Ray, 2026-12-27; built)

Pulsar calls the engine with the engine secret (`lessons-pass.ts`, agent queue item 447): `POST /internal/lessons/pass {}` gives
`{"token", "expires_at"}`, a GitHub pass of the hub's own connection to the lessons repo, to read only, for an hour at most. It
takes nothing from the caller, so it never opens another repo. 404: the hub hasn't connected that GitHub account; 403: the
connection ended or leaves the lessons out; 503: no GitHub App on this server; 502: GitHub refused. Pulsar asks anew for each
download and keeps no pass: the engine hands the same one out until ten minutes before its end.

## 5d. How a Stick did after a job (Ray, 2026-12-26; built)

The app asks the engine with the person's own sign-in, never Pulsar (`job-feedback.ts`, agent queue item 1117):
`POST /internal/job-feedback/ask {bot, message, thumb}` says `{ask}`; `/answer {bot, message, answer: "good" | "not_good" |
"send" | "closed"}` gives `{id, until}`, both null when no chat went; `/line {id, line}`; `/take-back {id}`; `GET` and `POST
/staff` for the owner's switch, `{available, on}`. The app sends ids, never a word of the chat: the engine reads it as that
person may, and takes the private parts out.

Pulsar reads what came in with the engine secret, for the platform's owner alone (core `stick_feedback.py`): `GET
/internal/job-feedback/board?days=7` gives `{good, not_good, unread, rows}`, rows by role and without a name of a person or a
business; `POST /internal/job-feedback/open {id, by}` gives one chat and writes down who opened it. After 30 days a chat is
erased and only the count stays. Older sides: an engine without these answers 404, and card, switch and row stay away.

**Instant support** (agent queue item 1340; `stick-help.ts`, its words in `stick-help-words.ts`): a person who sent a chat can
have it read by our support, one question to a model with no tools and no memory. What it says goes to that one Stick in the
same chat, as advice and never as a yes, and the Stick does the job over. `/ask` adds `help: {most}`, the most credits support
itself can use, and only then may an app offer it. `POST /internal/job-feedback/help {id, line?}` starts it and answers at once;
`GET /internal/job-feedback/help?id=` says how it stands: `{state, told, credits}`, `state` one of `working`, `told`,
`no_credits` (nothing was asked, the chat was sent all the same) and `failed` (may be tried again; an answer that held no
advice is still paid for). Only the person who sent the chat may ask. It is paid like a run from the business's credits, with a
run id `support-<id>~<time>` of its own (`charged-ask.ts`); what the Stick then does is an ordinary run.

A chat that is sent says which skills the Stick went by (patch 0172): `engine/<name>` for ours, `business/<name>` for one of the
business's own, of which only the name goes along. The board adds `skills: [{skill, chats, helps, kind, businesses, look}]`
(`look` from three businesses on), `helps: {count, told, credits}`, and on each row `skills`, `model` and `help`. When a chat is
erased, what was told and the names of the business's own skills go with it. `STICKS_INSTANT_SUPPORT=off` takes it all away.

## 5e. Pulsar wakes a Stick (agent queue item 492; built)

Pulsar sees that a customer needs one letter (a booking they missed, an invoice still unpaid after its last reminder) and
asks for a Stick to write it. Code: `wakes.ts`; Pulsar's side: core `pulsar/stick_wakes.py`.

`POST /internal/wakes` with the engine secret or the site's caller key: `{site, wake, try, job, title, task}`. `job` is
`diary`, `books` or `sales`; `task` is the Stick's whole brief in Pulsar's own words.

| Answer | Meaning |
|---|---|
| `{status: "woken", stick}` | That Stick has a run for it. The same `wake` and `try` again starts nothing and names the same Stick. |
| `{status: "later"}` | Nothing can start now: an update, a move, Claude is down, or the Stick is outside its hours. |
| `{status: "nobody"}` | No Stick of one of the business's owners can do it. |
| 400, 401, 404 | Not a wake; not Pulsar; a site this engine doesn't know. |

Anything but `woken` leaves the wake with Pulsar, which asks again every five minutes. The Stick whose job title fits is
asked first, then the chief of staff, else the business's first Stick.

The Stick hands the letter in with `hand_in_draft` (patch 0092), and the engine calls Pulsar as that Stick:
`api.wakes.hand_in {wake, subject, message}` gives back the whole letter as it will go, `{question, to, subject, message,
words}`; `api.wakes.leave {wake, why}` when no letter should go. The engine shows the letter on a card in that Stick's chat,
as an outgoing email draft, which the apps draw as their Email card and the website as its draft. The owner's answer goes to
`api.wakes.answer {wake, yes, words, to, subject, message}` in the name of the person who pressed (section 1's signed
requester), the last three as they left the letter on the card: `{sent, why}` closes the card, anything else leaves it open.
A yes that sent nothing is refused to the app, so that it never shows the letter as sent. `words` marks the letter that was on the card, so a
yes never reaches a newer one. The engine keeps the mark, not the letter.

## 5f. What a Stick's question is for (agent queue item 759; built)

A step that asks first is put in plain words by the engine (`ask-words.ts`, patch 0094), and the whole of it stands in the
question's text, because the apps draw nothing under a question. For a record in Pulsar the engine reads it first, with the
Stick's own reading call for its area, as the person who asked: `customer`, `supplier` or `party`, the total with `currency`, and
the due date are shown as Pulsar has them; nothing is added up. When Pulsar doesn't answer within eight seconds the question
says so, and making a record final has no yes then. A new tool that asks first needs a sentence there; the test fails without.

The ask block also has `about`: what the answer is for, on one line ("Make sales invoice INV-0142 final: for Sipho Nkosi,
R2,450.00"). Once the person picked, the app keeps the pick in the chat with that line on it, as it does for an answered
tender, and draws it from the block's own `answer` on every device. An app that doesn't know `about` shows the question.

A yes counts for the record as the card showed it (agent queue item 760, `as-shown.ts`): just before a record is made final or
cancelled the engine reads it once more. When its `about` line is another one, or it can't be read, the step isn't run and the
Stick asks again. A step that a rule or an "always" lets through without a question isn't looked at.

A rule a Stick offers has the block field `rule` too: `{change: ask | allow | block | remove, kind, value}`, with the rule's own
kind and value, so the app can take it off again. `POST /internal/approval-rules/words` with a person's own sign-in and
`{rules: [{kind, value}]}` answers `{words: [...]}` in the same order: the rules in plain words, for the app's list.

## 6. Later sections (not yet written)

- Engram (task 18): the end-of-day memory call, section 7.

## 7. Engram: the end-of-day memory call (task 18; built, on for every business)

A Stick starts each day from a summary of its chat; the person keeps the whole chat (the owner's ruling of 14 November 2026
and his words of 27 December). In the night of a business's own clock, between midnight and six, the engine puts what was said
before that midnight in each chat's summary and writes the summary to Engram through Pulsar. Which chats wait for a later look,
and why, stands at the top of `overlay/apps/sticks-engine/src/end-of-day.ts`. It looks every 15 minutes and keeps no list: a
night that was missed is made up for in the next one. `STICKS_DAY_SUMMARY=off` switches it off. A chat's summary is also made
early, once, when a business's credits run low (`credits-low.ts`).

**Call (engine to Pulsar):** `engram.remember`, one per chat per day.

```json
{ "tenant": "<tenant id>", "chat": "<chat id>", "day": "2026-11-15", "facts": "<summary text>", "round": 0 }
```

`round` is how often the chat was emptied (the thread's `historyCompactionGeneration`). A write of a new round replaces what
stood from an older one.

- Sent over the same unix socket as credits (`STICKS_PULSAR_SOCKET`), with the per-tenant secret.
- Success: Pulsar stores the facts in Engram for that tenant. Failure: it is logged; the chat's own summary stands, and the
  next night's write replaces what is there.
- Path: `POST /engram/remember`. Answer `{ok: true}`, or `{ok: false, reason}`. Engine side: `tenantEngram` in `pulsar-link.ts`.
- A member's private chat with a Stick is summarised for that Stick, but no copy of it is written to Pulsar.
- Forgetting (agent queue item 1019, `chat-memory-forget.ts`): every 15 minutes the engine asks each tenant's Pulsar
  `POST /engram/chats {tenant}` -> `{ok, chats: [{chat, round}]}` (ids only, never what is kept) and sends the chats that are
  deleted or emptied since to `POST /engram/forget {tenant, chats: [ids]}` -> `{ok, forgotten}`. A Pulsar without these calls
  answers `not_found` and is passed by.
- No Stick reads this copy. In its own chat a Stick already gets the same summary, which the engine keeps on the thread.
- External memory providers (Supermemory, Serenity, Honcho) stay switched off in the Sticks build, so
  memory does not leave the tenant.

### Rooms with other businesses

Two businesses with different owners can ask each other for a price, a delivery time or stock (agent queue item 299). Core
`pulsar/business_rooms.py` holds the rooms; code here: `rooms.ts`. Two businesses of one
owner have a room for jobs instead (`pulsar/business_jobs.py`, code here `room-jobs.ts`, agent queue item 1004). The calls take
the engine secret or the site's caller key.

| Call | Body | Answer |
|---|---|---|
| `POST /internal/rooms/question` | `{site, question, try, stick, user, task}` | `{status}`: `woken` (that Stick has a run for it; the same `question` and `try` again starts nothing), `later` (an update, Claude is down, or the Stick is outside its hours), `nobody` (that Stick is gone or isn't that `user`'s or an owner's). Pulsar asks again every five minutes. |
| `POST /internal/rooms/job`, and `/internal/rooms/limited-job` for a job that went without the owner's press | `{site, job, try, user, task, title, credits}`. `credits`: what the whole job may use before the chief of staff stops and asks (200 when left out); then the engine calls `api.rooms.job_waits` `{job, used}` as that Stick, and with `used` 0 when it goes on | `{status}`: `woken` (the chief of staff that belongs to `user` has a run for it, once for each `job` and `try`: a change is the next try), `later`, `nobody` (that person has no chief of staff there). |
| `POST /internal/rooms/note` | `{site, note, user, text}` | `{status}`: `told` (once, in the chat of that owner's most senior Stick, with no model turn), `later`, `nobody`. |

The Stick hands its answer in with `hand_in_answer` (patch 0098); the engine calls `api.rooms.hand_in {question, text, note}` as
that Stick, and Pulsar keeps it in that Stick's own business. The owner reads and sends it in the app, straight to Pulsar
(`api.rooms.answer`). Nothing in the engine can send an answer.

The chiefs of staff use one tool for jobs, `business_job` (patch 0098): `brief` keeps a brief for the owner to read and send
(`api.rooms.write_brief`), `hand_in` gives the work back (`api.rooms.hand_in_work`), and `list` and `read` show what was sent and
came back (`api.rooms.read_jobs`), only while the owner is the one who asked. A planned Stick for the brand (`briefs` in
`preset-team-list.ts`) does the same, all but `hand_in`. Where the owner lets a business's jobs go by themselves (Pulsar
`api.rooms.let_send`), `write_brief` answers `{job, sent}` and the brief is there at once. Otherwise sending a brief, asking for a change and saying yes
are the owner's own presses in the app, straight to Pulsar. Files go along with `brief` and `hand_in` by their path on the chief's
own computer, one to a call (`api.rooms.add_work_file {name, data}`, base64, 7 MB each, five at most), and `files` puts the ones that
came with a job there, in `from-other-businesses/` (`api.rooms.job_files {job, file?}`). Pulsar keeps the files and says which kinds go.

### The morning briefing

Every morning the chief of staff of each business a platform administrator runs reports to the hub's senior chief of staff,
who gives that person one morning brief of all of them (Ray 2026-12-28: "Let them not send if senior is there ... Senior
gives consolidated"). Core `pulsar/business_briefings.py` keeps the round; code here: `weekly-briefing.ts`. The calls take the
engine secret or the site's caller key.

| Call | Body | Answer |
|---|---|---|
| `POST /internal/briefings/when` | `{site, user}` | `{status}`: `due` (that person's senior chief of staff gives its morning brief within 45 minutes), `later`, `nobody` (no senior chief of staff, or its brief is paused). Starts nothing. |
| `POST /internal/briefings/ask` | `{site, briefing, user, monday}` | `{status}`: `woken` (that person's chief of staff in this business has a quiet run for it; the same `briefing` again starts nothing), `later`, `nobody` (that person has no chief of staff there). Never the senior chief of staff. |

The Sticks use one tool, `weekly_brief` (patch 0118): `hand_in` gives a chief's three lists to Pulsar (`api.briefings.hand_in`);
`leave_out` and `take_in` are the senior chief's, only while the owner is the one who asked (`api.briefings.choose`).

The engine asks Pulsar as the Stick, with that Stick's own person named and signed: `api.briefings.today` when the senior chief's
morning brief starts (what came in, and from whom nothing did), and `api.briefings.joined` before a business's chief gives its
own. `joined: true` skips that one; anything else, no answer included, lets it come.

### The senior chief of staff and the companies

On its owner's word the hub's senior chief of staff writes to the chief of staff of one of that owner's companies, Sticks
Platforms too, and gets an answer (Ray 2026-12-28: "senior chief of staff can't talk to any chief of staff yet"). Core
`pulsar/chief_talk.py` keeps every message and says whose companies these are: only the ones that person owns, never a business
they only link. Code here: `chief-talk.ts`. The calls take the engine secret or the site's caller key.

| Call | Body | Answer |
|---|---|---|
| `POST /internal/chiefs/ask` | `{site, message, user, text, reply?}` | `{status}`: `woken` (that person's chief of staff in this business has a run for it, once for each `message`; nobody there asked for it, so it opens no mail and every yes of that business still stands), `later`, `nobody`. Never the senior chief of staff. With `reply: 1` it is the senior one's reply to what this chief brought, and needs no answer. |
| `POST /internal/chiefs/heard` | `{site, note, user, text, news?}` | `{status}`: `told` (once, word for word in the chat of that person's senior chief of staff, with no model turn; with `news: 1` the chief started the talk itself, and the senior one also gets one run in which it may reply once), `later`, `nobody`. |

The Sticks use three tools (patch 0154): `ask_chief` (the senior chief of staff alone: `list`, `ask` and `read`, by
`api.chiefs.companies`, `api.chiefs.ask {to, text}` and `api.chiefs.read {to}`, only while the owner is the one who asked),
`answer_senior_chief` (a business's chief of staff: `api.chiefs.answer {text, message?}`; without `message` it starts the
talk, five a day) and `answer_chief` (the senior one: `api.chiefs.reply {message, text}`, once, with nobody asking). What Pulsar
answers to `ask`, `answer` and `reply` holds what these two calls would bring, so the engine does it at once; Pulsar repeats them within
five minutes until they are done.

At every turn a Stick is told who is really on its team, and the senior chief of staff also which companies it reaches (`team-note.ts`).

The chief of staff looks up when the owner is free with `owner_free_time` (patch 0132, code here `owner-time.ts`, agent queue item 782).
The engine calls `api.my_calendar.days {day, count}` as the Stick, with the owner who asks named and signed; nobody asked, nothing is read.
Pulsar gives of another business only from when to when and its name, and the engine leaves the name out where colleagues can read the chat.

A business that ran on another system brings its lists over (agent queue item 1082; code here `bring-over.ts`, patch 0145). While
`api.bring_over.state` answers `ask: true`, the chief of staff asks once whether it did. The Sticks use one tool, `bring_lists_over`:
`answer` saves that (`api.bring_over.answer {said}`: yes, later or no), `file` hands a list in (`api.bring_over.read {kind, file,
file_name}`, the file as base64 and 7 MB at most). Both go out as the Stick, with the person who asks named and signed. The answer is
how many lines there are, never what they say, and it adds nothing: the person looks the list over and says yes in the app or on the
website. A server without these calls has nothing to ask.

### What every Stick knows of its business

Agent queue item 1343 (`business-details.ts`, patch 0173). At the start of a turn the engine asks `api.erp.own_contact.told`, as the Stick and for the
person who asks: `{business, website, no_website, app, no_app, phone, address, chat: {site, stick}, may_save}`. Every Stick of the business hears it, kept five
minutes; `chat.site` only the Stick that answers the website chat. A lesson's host, the onboarding chat, a private chat and somebody in a chat app hear nothing.
What is missing is asked when somebody needs it, and saved with `save_business_details` through `api.erp.own_contact.save_for {website, app, phone, changed}`:
only what that person typed in that chat ("none" when there is none), and only for somebody who runs the business, which Pulsar checks. What is there already
changes only with `changed`. A server without these calls: no note, and nothing is asked.

### A business's website chat

`POST /internal/website-chat/answer` (engine secret), from Pulsar's `website_chat.py`: `{site, stick, on, business, facts, rules, pupils, lines: [{who, text}]}` (`on`: the address of the site that the chat stands on) gives
`{status: "answered" | "nobody", answer, person: "no" | "offer" | "now", used_micros}`. One plain call to the cheapest Auto model of Anthropic or Groq, the two that the websites' privacy texts name (`MAY_ANSWER` in `overlay/apps/sticks-engine/src/website-chat.ts`):
no run, no tools, no memory. Pulsar holds the chat, the limits and the credits, and charges `used_micros`. Without a question in the last line it is a 400, and no model is asked.
From `phone_answers.py` the same call has `place: "whatsapp"` and `hours: "open" | "closed"` (answer only then, by the business's own hours), and may come back as `{status: "quiet"}`: say nothing (`phone-answer.ts`).
`POST /internal/website-chat/group` (engine secret), from `phone_answers.py`: `{look, lines}`, lines of a group that is only read, gives `{status: "read" | "nobody", fits: [places in lines], used_micros}`.

`POST /internal/website-chat/stick` (engine secret), when the owner switches the chat on: `{site, stick?}` gives `{stick: {id, name} | null}`: the Stick
the owner picked while it works there, else the team's one for visitors (`visitors` in `preset-team-list.ts`), else the business's own Customer care Stick,
made then under its chief of staff (`website-chat-stick.ts`). null: nobody leads the business yet, so the owner picks one.
Visitors who push and pretend, with a real model: `tests/test_website_chat_talks.py`, by hand with the workflow "Live tool-use (Groq)" and its field `website_talks`.

### The business's figures

`api.erp.figures` (pay, `pulsar_erp/figures.py`) counts a business's sales, debts, bills, bank and cash from every confirmed
paper, for the person the Stick works for and by that person's rights; with `first` and `last` the sales of that time only. The
engine puts the answer under the morning brief, the Friday report and the weekly review, and the tool `business_figures` gives it
to a Stick that somebody asks (`business-figures.ts`, patch 0171). A Pulsar without the call changes nothing in a brief.
Records that a Stick looks up come without empty fields, and only as many as fit whole, with a word on how to read on
(`record-answers.ts`).
