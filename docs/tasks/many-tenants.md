# Many tenants in one engine (Ray 11-22)

Ray: "The rule was one docker had one rakazo inside. It didn't limit tenants. A shared docker means all tenants will use that same rakazo that is inside their docker."

## Step 1 (this PR): each tenant its own organization, chosen at sign-in

- `tenants.ts`: table `sticks_tenants` (tenant, signing site, organization, default space, Pulsar public key). Each tenant gets its own upstream organization and default space; upstream's membership and per-space row-level security keep tenants apart.
- `POST /internal/tenants` (engine secret) `{tenant, site, company, public_key}`: caller is Pulsar's first start (core). Create-only: repeating it with the same key is harmless; a different key for an existing tenant is refused (409), and so is a tenant name or site that belongs to another tenant (400). Key rotation will be its own call, signed by the current key (later).
- Sign-in (`pulsar-front.ts`): the site that signed the token names the tenant; only that tenant's key can verify it, and the session lands in that tenant's organization and space. The tenant list is held in memory, so a refused token still costs no database call.
- A token whose Pulsar user name contains `/` is refused (401) for every tenant, and an unknown signing site with no legacy key also gets 401 (nothing about the setup is revealed).
- User ids carry the tenant (`acme/Administrator`), since every tenant has its own "Administrator".
- Backward compatible: with `STICKS_TENANT` set (one engine per tenant, today's PlatformStack), that tenant is registered at boot on its existing organization with plain user ids, so its users, chats and Sticks stay theirs. `STICKS_TENANT` is no longer required.

## Step 2 (part): each Stick talks to its own tenant's Pulsar site

- One Pulsar in the docker serves every tenant's site and picks the site from the Host header only. The Pulsar plugin proxy and the Stick account setup now connect to the docker's Pulsar address with `Host: <the Stick's tenant site>` (`pulsar-site-fetch.ts`; Node's fetch would replace a custom Host, so this uses node:http). The site comes from the Stick's organization in `sticks_tenants` (`pulsarSiteForStick`), so a Stick of tenant A reaches only tenant A's site.
- Fail closed: on a docker with registered tenants, a Stick with no tenant is refused (503) instead of going to a default site. With no registered tenant (one engine per tenant), nothing changes.

## Next steps

2. Rest of step 2: Stick accounts and keys (the Pulsar proxy, record cards, onboarding and features still assume one tenant).
3. Credits per tenant (each run charged to its own tenant's Pulsar).
4. Two-tenant isolation tests on a real database.

## Shared engine docker (Ray 2026-12-07)

Every docker (hub and tenants) stops bundling the engine; one engine docker per server (PlatformStack#466). Pulsar is
reached over the docker network (core#1837, `STICKS_PULSAR_LISTEN`, calls carry `X-Sticks-Site`).
- Done here: `pulsar-link.ts` keeps where each tenant's Pulsar listens (`sticks_tenant_pulsar`; `POST /internal/tenants`
  takes an optional `pulsar_url` = `http://host:port`, stored and moved on re-registration) and `pulsarCall` makes one
  call to either a unix socket or a tenant's Pulsar with its site.
- Next: credits, Engram, the Pulsar plugin proxy and Stick accounts pick the target per tenant (today they use the one
  engine-wide socket and `STICKS_TENANT`); wake-ups out of memory; then core's first start sends `pulsar_url`.

## A business that leaves (queue items 466 and 467, 2026-12-22)

`tenant-leave.ts` erases a tenant for good, after the days its Pulsar names. `sticks_tenants_leaving` holds who left and
when each is erased; a look every hour erases what is due. The engine's own rows go first (found by the same columns as
a rename counts), then upstream's own organization deletion (patch 0144) ends app access and removes Sticks, computers,
files and chats, then the people and the tenant row. A new `sticks_` table needs nothing here when it has an
organization, space, Stick, chat, user, tenant or site column; any other goes on `OTHER_ROWS` or `NOBODYS`, or
`tenant-leave.test.ts` fails. Tested on a real database in `tenant-leave-db.test.ts`.

The privacy policy promises that a closed business's chats are gone within 30 days, so the erase starts three hours before
the last of the days is over. A chat that is only cleared, or whose Stick is deleted, takes along what our own tables hold
of its words: `chat-rest.ts`, a pass every 15 minutes. Rows from before its first start stay until `STICKS_CHAT_REST=all`
is set; `off` stops the pass. A table that keeps words of a chat goes on its list `REST`.

## Renaming a tenant in place: the hub becomes Sticks Platforms (queue item 115, 2026-12-20)

On the one Pulsar site the hub is the business `sticks-platforms` at `sp.usesticks.com`, while today's Sticks, chats
and memories sit in tenant `hub` at `platform.usesticks.com`. The plan agreed on 2026-12-18 relabels the tenant rather
than copying anything (agent `.rokct/sessions/2026-12-18-sticks-three-containers.md`, "Hub level").

- **User prefix** (`sticks_tenants.user_prefix`): a tenant's engine user ids are `<user_prefix>/<Pulsar user>`. It is the
  tenant's name at registration and never changes, so after a rename the owner is still `hub/Administrator` and keeps
  their Sticks and chats. It is unique: no new tenant can take a name another tenant's users start with.
- **Platform flag** (`sticks_tenants.platform`): the platform's own business (no credit limit, lead Stick and hub team
  at the owner's sign-in, the onboarding token, the Administrator never deleted). Set once from the name `hub` when the
  column is added, or at the first registration of `hub` or `sticks-platforms`; then it travels with the row. At most
  one tenant has it. Registering the other platform name while one exists is refused, so the hub never gets a second,
  empty Sticks Platforms space.
- **Old names** (`sticks_tenants_renamed`): the name and address a tenant left. Registering under them is refused, so a
  Pulsar still starting as `hub` at `platform.usesticks.com` gets an error, not a new empty organization.
- **The command** (inside the engine container, `tenant-rename.ts`):
  `node /opt/sticks/build/up/apps/sticks-engine/dist/sticks-org.mjs rename-tenant hub sticks-platforms sp.usesticks.com --backup /data/rename-hub.json [--check]`.
  `--check` reports the rows it would change and the tenant's row counts, and changes nothing. Without it the engine
  must be drained (`POST /internal/drain`); in one transaction it writes the backup (a new file, every row it changes),
  renames the tenant row and the rows keyed by its name or address (`sticks_tenant_pulsar`,
  `sticks_onboarding_sessions`, `sticks_site_features`, `sticks_caller_sites`, `sticks_drain_sites`), and counts the
  tenant's rows in every table before and after (by organization, space, Stick, chat and user columns, read from the
  schema), rolling back on any difference. `POST /internal/resume` then reloads the tenant list.
- **Way back:** the same command with the names swapped (`rename-tenant sticks-platforms hub platform.usesticks.com`).
- **Order in the switch:** drain, rename, then deploy business mode. If Pulsar registered `sticks-platforms` first, the
  engine refuses it (the hub already holds the platform flag) and Pulsar logs it; the rename then lets it in unchanged.
  Pulsar must keep signing with the hub's current key (the engine refuses a known tenant with another key).
