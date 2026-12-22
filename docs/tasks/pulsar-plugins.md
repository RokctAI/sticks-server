# Pulsar plugins (Ray 11-21: every part of Pulsar reachable from Rakazo by plugin)

- `pulsar-plugins.ts`: one plugin per area (`PULSAR_AREAS`: crm, selling, accounts, stock, hr, projects). Each has five tools: find and get (read-only), and create, update and submit (each write asks the owner, by upstream's approval rule).
- Seeded at boot as drafts (`pulsar-<area>`). Nothing is callable until a tenant admin approves the area, so approving an area is the switch.
- Proxy `/internal/pulsar/:area/:op`: it only touches that area's record types. It calls Pulsar's `/api/resource` at `STICKS_PULSAR_URL` (inside the same container) with the calling Stick's own token (see Stick accounts). That Stick user's roles in Pulsar decide what is visible. Only the engine secret is accepted (Stick runs); a person's session, guest or not, gets 401.
- Callers: Stick runs (the plugin tools), and the call rules' contact check. The CRM area is the first one used, for calls (Contact, Lead, Customer).
- Not yet: the live end-to-end check (a real model calls the CRM plugin against a real Pulsar), to come as a manual workflow like `live-tool-use.yml`.
- Differs from the first proposal: calls run as the Stick's own Pulsar user, not as the signed-in person, because plugin calls carry the plugin's connection rather than the person's session.

## Stick accounts (Ray 11-22: "in sticks a bot has account similar to human")
- Each Stick is its own Pulsar user with a role the tenant gives it. The proxy uses the Stick's own token for the Stick named in `X-Sticks-Stick`; there is no shared Sticks account.
- `X-Sticks-Requested-By` (the person who asked or approved) is passed to Pulsar as `X-Requested-By`, so the record shows the Stick as the doer and the person as requester.
- Who asked is worked out by the engine from the run (`src/asker.ts`, patch 0087), and named by the name Pulsar knows them by: the part of the engine user id after the tenant, or `HUB_ADMIN_EMAIL` for the platform's own administrator. The engine's user rows still hold only `.invalid` addresses. The same names go to `/sticks/directors`.
- Whose apps a Stick may open is Pulsar's rule (core `pulsar/connector_access.py`): only those of the person who asked. Nobody asked, so no app is offered or opened, when the run answers someone else in a shared chat app, when a Stick of another space woke it, when a ticket woke it in a space with more than one person, or when the person is no longer in the business. A routine counts as asked by the person whose routine it is.
- Only people the tenant allows to work with a Stick can direct it; that is enforced where a run starts, since this proxy takes the engine secret only. Create, update and submit asking the owner is also enforced upstream, not in this proxy.
- Core side: core#1627 (Pulsar user per Stick, `X-Requested-By` stamped on records).
- Account setup: the engine's 15-minute pass asks the Stick's Pulsar for the account of any Stick it holds no token for (`/sticks/account`, `stick-account-ensure.ts`) and keeps the token sealed (AES-256-GCM, key from the engine secret) in `sticks_pulsar_tokens`, because /run/secrets is read-only at run time (`stick-pulsar-accounts.ts`).
- Role training: the same pass gives each Stick the training for its job, however it was hired (`stick-training.ts`, queue item 328). Pulsar's `/sticks/training` answers the roles the business gave each Stick and the company's country; a Stick with only the "Stick" account role is trained by its job title. Sticks made before the pass first ran wait for `STICKS_TRAIN_EARLIER_STICKS=1`.

- First-start hand-off (Ray 11-22 "Agreed"): Pulsar creates the onboarding Stick's account when the site first starts (switched off when the plan has no AI) and posts `{user, token}` to `POST /internal/sticks/:stick/pulsar-token` with the engine secret. Caller: Pulsar's first-start provisioning (core thread).
