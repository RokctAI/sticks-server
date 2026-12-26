# Rules for anyone changing this repo (people and agents)

A CI job, "House rules", rejects PRs that break these. Full list and how to fix each:
RokctAI/shared-workflows `scripts/house_rules/RULES.md`.

- Changes to Rakazo go in `patches/` only: make each with `git format-patch -1` from a checkout of
  the pinned tag, Subject `Sticks: <what it changes>` (our Apache-2.0 change notice), add it to
  `patches/series` and a line to `patches/CHANGES.md`. Copies of upstream PRs carry
  `Upstream: elie222/rakazo#N`. Never edit upstream's LICENSE or NOTICE.
- No aliases or compatibility shims when renaming: update every caller, delete the old name.
- Never name the engine in product copy; a Stick is never a "bot"; never "by ROKCT".
- No secrets in code; use MONOREPO_PAT for GitHub access rather than a new secret.
- PR body says what changed, why, and how it was tested.
- Engine versions: bump `VERSION` (semver) in the PR that should become a release; on merge the
  Release workflow tags it `v<VERSION>`. v1.26.1 was made beside main on 2026-12-26 (1.26.0 plus patch 0125 only), so
  main's next release has a number above it. PlatformStack pins both the tag and its commit. Never expose
  the upstream base version or commit publicly (headers, API fields, pages, release notes); it stays
  in `upstream.pin`, internal and hub-admin only.
