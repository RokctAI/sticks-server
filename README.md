# sticks-server

Our changes to the Sticks AI server, kept as a small patch set on top of a pinned upstream release.
No upstream source lives here. Upstream is read straight from https://github.com/elie222/rakazo
(Apache-2.0); there is no mirror or fork to depend on.

| Path | What it is |
|---|---|
| `upstream.source` | Where upstream lives and its image names, never a version. The release we run is the Sticks app's pin (`version.json` "upstream" in the repo named by `STICKS_APP_REPO`, same owner), so the server only moves after the app does. |
| `patches/` | Our ordered patch set (`series`). `0001` adds an idle-timeout option to the database pool (`packages/db/src/client.ts`) and passes it from `apps/api/src/app.ts` (`DB_POOL_IDLE_MS`). `0002` refuses `organizations/create` and `spaces/create` (one organization and one space per tenant). `0010` adds the prompt-injection guards (hidden text stripped from outside content, links read in outside content always ask, browse freely off after outside content, send/delete/pay always a person after outside content, Spam/Junk not read without the owner's word, email sender check, html/zip/program attachments not opened). The overlay sandbox blocks hidden files for its file tools and blocks the plain shell cases (cat .env); it is best effort for shell commands. `0003` removes the app's imports and mounts of the spec 11.2 modules that sit directly under it (account export and import, inbound email, marketing email, plugin submissions, referral email). Messaging, billing, devices and the `@rakazo/adapters` barrel are not cut yet. |
| `contracts/used-procedures.txt` | The server calls our Dart app makes (generated from the Dart source by `scripts/extract_used_procedures.py`). Checked against every new upstream tag. |
| `scripts/sync_upstream.py` | Finds the newest upstream tag, applies our patches to it, checks the contract, builds our overlay on it (`build_engine.py --tag`), writes a report. Never pushes. |
| `scripts/upstream_suite.py` | Runs upstream's own test suite on plain upstream and on our engine (CI job "Upstream's own tests still pass on our engine"). Fails on any upstream test that passes plain and fails ours, unless `contracts/upstream-test-differences.txt` lists it with the patch and reason. |
| `overlay/` | Our engine code as new files only, copied onto the pinned upstream checkout at the same paths by the build. See `overlay/README.md`. |
| `scripts/build_engine.py` | Clones the pinned tag into `--workdir`, applies `patches/series`, copies `overlay/` on top (refuses on any collision), then runs upstream's install, typecheck, our overlay typecheck and our overlay tests. Run by CI's Engine job. |
| `scripts/measure_engine.py` | Builds the engine into `--workdir`, starts a disposable Postgres 18 and the built engine, and writes its idle memory (RSS of the process tree) to `--summary`. Run by CI's Measurements job. |
| `scripts/render_env.py` | Prints the image lines (tag + digest) the hub adds to a tenant's `.env`. |
| `templates/stick-defaults.md` | The default instruction block every Stick gets (use the shared board, work through a list without stopping). Applied by the backend with `scripts/stick_defaults.py`, never by patching upstream's prompt. |
| `scripts/keep_going.py` | Keep-going loop: when a Stick's run ends with open board tickets or scratchpad items and it is not waiting on the owner, send one "continue". On for every Stick by default (each can be switched off); capped tries, per-day count and spend. Policy sample in `deploy/keep-going.sample.json`. Logic and tests only; the backend supplies the client. |
| `scripts/sticks_client.py` | Small client for the Sticks server API (same wire format as the app). Connection settings from the environment only. |
| `scripts/apply_stick_defaults.py` | Replaced by engine first boot (`first-boot.ts`). Writes the default instruction block into every active Stick (dry run unless `--write`; refuses to overwrite an edit made at the same moment). |
| `scripts/keep_going_runner.py` | Replaced by the in-engine loop (overlay keep-going.ts); do not deploy. Runs the keep-going loop against the server as a small sweeper (bounded batch per tick, saved cursor). Sticks switched off in the policy are never read. The loop ends on complete (board empty) or blocked (with a reason). |
| `scripts/setup_tenant.py` | Replaced by engine first boot (`first-boot.ts`, `STICKS_COMPANY_NAME`). Tenant setup on the server: names the tenant's one space after the company and applies the default instructions. |
| `templates/report.md` | Report layout (status, patches, contract check, changelog, what to do). |
| `scripts/reporting_lines.py`, `docs/reporting-lines-and-templates.md` | Reporting lines, pings by role and Stick templates: design and tested reference rules. |
| `deploy/` | Sample settings and compose override (no secrets; settings are agreed one by one first). `onboarding-connector.sample.json` is the onboarding bot's three tools (state, save answer, finish) as an OpenAPI connector with placeholder URLs; the control SDK serves them, and the bot reaches them as a connector (spec 4.8). |
| `templates/onboarding-bot.md` | The onboarding bot's instruction (spec 4.8): one question at a time, save each answer, never guess, finish only when the tenant says so. The logic lives in the control SDK, not here. |
| `scripts/upstream_watch.py`, `.github/workflows/upstream-watch.yml` | Weekly report on releases newer than our pin: security fixes to port, ideas worth borrowing, and whether an upstream PR we copied has merged (and the release that ships it). Opens an issue when there is a security fix or a merged copy. Never moves the pin. |

## Moving the pin (rare: we stay on our release, Ray 2026-12-12)
`scripts/sync_upstream.py` is run by hand only, when a move is decided. What it does:
1. The script looks for the newest `vX.Y.Z` tag on upstream (main and `edge` are never followed).
2. It clones that tag into a temp folder, applies `patches/series` on top, and checks every procedure
   in `contracts/used-procedures.txt` still exists in upstream's `packages/contracts/src/rpc.ts`.
3. It writes a report with the upstream changelog entries since our pin (Changed / Removed / Fixed) and a comparison of the pinned version with the new one by area (mobile, web, desktop, server, contract, infra, website...). If the mobile, web or desktop app changed, the report says CHECK BY HAND with the changed files and commit subjects, so someone can decide whether any of it is worth bringing to the Sticks app.
4. Our overlay is built on the newer tag (`scripts/build_engine.py --tag <new>`, a fresh folder, same
   checks as CI's Engine job). The report shows the build output.
5. Exit code: `0` up to date, `10` newer tag ready (pin move proposed), `20` a patch conflicts,
   `30` the app would break, `40` our overlay does not build on the newer tag. The pin never moves on
   `20`, `30` or `40`. When both `30` and a build failure happen, the code is `30`. A patch conflict
   (`20`) skips the build.
5. Never force-pushes, never writes to upstream, never changes `main` except through a merged PR.
   A new pin is tested on a test instance before the production server. Hub deploys read the app's pin;
   only the control hub controls Docker.

Run it by hand: `python scripts/sync_upstream.py --report report.md` (add `--write-pin` to update the
pin file when the result is `10`). Tests: `python -m unittest discover -s tests -t .`

## Testing: two layers

1. **Here, with stand-ins.** Overlay tests (vitest) and `tests/` (Python) run in this repo's CI. Services outside the engine, such as Pulsar's engine socket, are faked (`e2e-steps.test.ts` starts a Pulsar stand-in).
2. **In PlatformStack, with the real services.** PlatformStack's `platform/tests/run_platform_test.sh` (run by `pulsar-images-check.yml`) brings up the built images (its Postgres, the Pulsar hub and tenant) and reruns this repo's own tests with the stand-ins dropped. Today that is `e2e-steps.test.ts`, pointed at the tenant's real socket with `STICKS_E2E_PULSAR_SOCKET` and `STICKS_E2E_ENGINE_SECRET`.

**When you patch:** if you add or change a test that uses a stand-in for a real service, make it also run against the real one (an env switch like `STICKS_E2E_PULSAR_SOCKET`; skip a step only where CI can't reach the service, such as Google Play), and update PlatformStack's platform test to run it (`--only <file>` in `run_platform_test.sh`, and its pinned `STICKS_E2E_REF`). Say in the PR which platform test covers it.

## Status
Seeded 2026-11-09 on upstream `v0.8.0`. Pin moved to `v0.11.0` (commit `ef5c3dd9`, image index digests
from `docker buildx imagetools inspect`) on 2026-11-15. On that pin, `scripts/sync_upstream.py` reported
all 131 procedures in `contracts/used-procedures.txt` present in upstream's `rpc.ts`, and no patches
(stock upstream). The scheduled workflow is NOT yet run on GitHub. Nothing is deployed from here yet.

Pin moved to `v0.16.0` (commit `6e24f7e6`) on 2026-11-28 (fixes issue #98). Upstream moved most files into
subfolders after v0.11.0 (for example `packages/adapters/src/runs/...`, `packages/db/src/threads/...`) and
split `packages/contracts/src/rpc.ts` into per-area `*-rpc.ts` files, so all ten patches were re-fitted and the
overlay's deep imports updated. All 131 procedures the app calls still exist. Details: docs/repin-v0.16.0.md.

The pin is now `v0.32.0` (moved from `v0.26.0` on 2026-12-17, Ray's ask). All patches were re-fitted;
two upstream PR copies were dropped because upstream merged them. Between pin moves, security fixes from
later upstream versions are brought over as patches (with an `Upstream:` line, see `patches/README.md`).
The patch set and what each patch does: `patches/CHANGES.md`.

Upstream's web app (`apps/web`) is never built or run (Ray, 2026-12-17: Sticks uses its own Dart app).
`scripts/build_engine.py` deletes it from the checkout after patching, and refuses any patch or overlay
file that touches it; the upstream suite drops it from the plain checkout too, so the two runs match.

## Licence
Apache License 2.0 (see `LICENSE`), the same licence as upstream Rakazo. `NOTICE` records the
copyright and the upstream attribution. Any build or image made from upstream source plus our
patches must keep upstream's own LICENSE and NOTICE files.
