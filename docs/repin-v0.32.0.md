# Repin v0.26.0 -> v0.32.0 (2026-12-17)

Ray, 2026-12-17: "Repin to latest and update server patches ... Make our server not allow rakazo web app to be
built and run. We use or dart app. Repin in our sticks app". v0.32.0 is the newest upstream release on that day.
The Sticks app's version.json moves to v0.32.0 in the matching RokctAI/sticks PR. The app needs no code change:
all 134 procedures in contracts/used-procedures.txt exist in v0.32.0.

## Patch set
- 65 patches, re-fitted one by one with a 3-way apply onto v0.32.0 and regenerated with `git format-patch`
  (0070, merged on main the same day, re-fitted too).
- Dropped 0012 (upstream #6915) and 0063 (upstream #8681): upstream merged both, in v0.28.1 and v0.29.0.
- 0008 no longer edits apps/web (tool activity view): the web app is not built any more.
- Conflicts that needed a decision (the Sticks side is kept in each):
  - 0003, apps/api/src/app.ts: our cuts stay (account import route, referral emails, plugin submissions,
    marketing emails). Upstream's new home cleanup, desktop sign-in routes, cache cleanup and seat worker stay.
  - 0004, app.ts: messaging stays cut. The new deployment messaging settings and personal Linq are undefined.
    Our own settleWithTimeout copy is removed because upstream now exports it from @rakazo/core.
  - 0006, packages/db/src/threads/events.ts: the finished-run hooks run, and upstream's new return shape is kept.
  - 0007, builtin-skills.prompt.ts: only "Building a plugin" is removed; the new dev sandboxes entry stays.
  - 0008, history-retrieval.ts: our turn-time filter on upstream's new async visibility query.
  - 0040 and 0043, tool bridge and core tool set: our tool lists next to upstream's new dev sandbox tool;
    the meeting transcript tool import is gone with the deferred tools.
  - 0042, model-selection.ts: uses upstream's personalModelIn (modelCredentialProviderFilter was removed).
  - 0049, bot-thread.ts and bot-repository.ts: our allowed-Stick filter combined with upstream's new
    visibleBotWhere and space owner check.
  - 0057, account-rpc.ts: the phone field joins upstream's new labToggle and dismissChangelogIds.
  - 0059, routine-watch.ts: our read-only check before upstream's new watch provider check.

## Web app not built
scripts/build_engine.py deletes apps/web after patching (NOT_BUILT) and refuses any patch or overlay file under
it. The api already treats a missing web build as no build (apps/api/src/http/client-build.ts), and
`pnpm install --frozen-lockfile` passes with apps/web removed. scripts/upstream_suite.py drops apps/web from the
plain checkout too, so its tests are not counted as missing on ours.

## Memory leak (Rakazo #8572, #6204)
The v0.28.0 notes say upstream reduced API memory growth in long subscriptions and repeated MCP calls (#8646,
#8647). Neither issue is referenced as fixed, so heap-guard.ts stays until the heap log on our engine is flat.

## Checks run (local, Node 24.24.0)
- The series applies with plain `git apply` on a clean v0.32.0 checkout; the tree matches the fitted branch.
- `pnpm run check` passes, 25 of 25 tasks.
- Overlay typecheck: only the private @rokct/hub-token module is missing locally (CI fetches it).
- Overlay vitest: 117 of 122 files pass; the other 5 need Docker Postgres or hub-token, which CI has.
- Upstream's own suite (scripts/upstream_suite.py, both runs without apps/web): 0 regressions, 0 missing,
  0 stale. 27 tests change result on purpose; one new line for 0016 (upstream's new sandbox note is read only
  from the upstream product skill, which the Sticks skill replaces).

## App features left out on purpose (Ray, 2026-12-17)

Of the 19 app features upstream gained from v0.26.0 to v0.32.0, the Sticks app built swipe to reply, editing outgoing messages and posts, patch and diff files, Sent and Seen ticks, and recording an in-person meeting. The other 15 are left out on purpose, each with its reason, in RokctAI/agent `docs/sticks/left-out-on-purpose.md`. `scripts/upstream_app_changes.py` reads that list and now also matches upstream app file names (such as `point-ask/*`), so the next update check lists changes to those features as skipped, not as gaps.
