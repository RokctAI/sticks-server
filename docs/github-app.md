# GitHub for Sticks: the Sticks GitHub App

Ray (2026-12-06): Sticks use GitHub through one GitHub App, and not only for code. A company can point a Stick
at research or docs kept in a repo. Code: `overlay/apps/sticks-engine/src/github-app.ts`, patch
`0032-sticks-github-tools`.

## Create the App once (Ray)

On GitHub, go to the RokctAI organization, then Settings, Developer settings, GitHub Apps, New GitHub App.

- **Name:** Sticks (the URL name GitHub gives it, for example `sticks`, is the slug).
- **Homepage URL:** https://usesticks.com
- **Setup URL:** `https://<engine host>/internal/github/setup`. Tick "Redirect on update".
- **Callback URL:** the same `https://<engine host>/internal/github/setup`.
- **Request user authorization (OAuth) during installation:** ON. GitHub then sends the installer back with a
  sign-in code, and the engine uses it to check that the installation really is theirs.
- **Webhook:** untick Active (none needed).
- **Repository permissions:** Contents read and write; Issues read and write; Pull requests read and write;
  Metadata read-only (GitHub sets this one).
- **Where can it be installed:** Any account (so every company can install it).

Then make a private key (button at the bottom of the App page), which downloads a `.pem` file, and a client
secret ("Generate a new client secret" near the top). Copy the client secret straight away, because GitHub shows
it only once.

## Give the engine five secrets

Put these files in the engine's secrets folder (the same place as `engine_secret`):

| File | What goes in it |
|---|---|
| `github_app_id` | The App ID number from the App page |
| `github_app_private_key` | The whole `.pem` file |
| `github_app_slug` | The App's URL name, for example `sticks` |
| `github_app_client_id` | The Client ID from the App page (starts with `Iv`) |
| `github_app_client_secret` | The client secret you generated |

Without them the GitHub tools stay hidden from every Stick.

## Each company connects once

The company's owner or an admin opens the link from `GET /internal/github/install-link` (signed in). GitHub
signs them in first: owners that have Sticks already come in at once. With none, they go on to GitHub's install page, which
asks which repos to give Sticks, then sends them back to `/internal/github/setup`. Before saving it in
`sticks_github_installs`, the engine runs four checks:

- the signed state (one hour, tied to the company the admin is signed into);
- the sign-in code, exchanged for the installer's token, with the installation id having to be in that person's
  own `GET /user/installations` list (ids are sequential, so the id in the URL is never trusted on its own);
- that the person manages it: it is on their own GitHub account, or they are an admin of every repo it covers. That
  list also holds accounts where they may only read one repo;
- that the installation isn't already connected to another company. The engine makes an installation token for each call (cached for up to an
hour), so nobody pastes a token and no Stick sees one.

In the app that is Home, their photo, Plugins, then GitHub.

A business can connect several owners (a person's account or an organization), each with its own row on that page
(`github-owners.ts`). `install-link` also gives `owners`, GitHub's plain sign-in: it brings in every owner of that person
that has Sticks already, because GitHub's install page sends nobody back for one of those. **Disconnect** takes one owner
off (`POST /internal/github/disconnect`, the owner or an admin): Sticks is uninstalled there at GitHub, so every key for it
stops at once, and the others stay. When GitHub doesn't answer, nothing changes.

## The server's own use: Supacharge's lessons

The hub's connection also lets the server itself read the private lessons repo (Ray 2026-12-27; `lessons-pass.ts`). For that the
hub, not Supacharge, connects GitHub and gives the App the lessons repo. No other business or Stick reaches it that way.

## What a Stick can do: a code job

A Stick asks before it works on code (Ray 2026-12-26). `github_list_repos` shows the repos the company gave the App; for
anything else it calls `github_start_code_job`, which puts one card in its chat: what it wants to do, in which repo,
whether it may only look or draft a change, and after how many credits it stops (100, 200, 500, or no limit, which only the person can pick). Only the owner or an
admin can press Start, and can change all of that first. Code: `code-jobs.ts`; the rules are in `withinJob` (github-app.ts).

- **Before Start** every other GitHub tool refuses, and so does one for another repo than the card's.
- **Only look** refuses every write.
- **Draft a change** gives the job one branch of its own (`stick/...`, never an existing one). The engine puts that branch
  into every write, whatever the Stick names, so nothing lands on the main branch. Nothing under `.github` is written,
  because GitHub runs that by itself. The pull request opens as a draft (as an ordinary one where the plan has no
  drafts).
- **Issues, comments and a merge** ask the owner each time. A merge asks in "Never ask" too, and its card has no "Always
  allow" (patch 0125). A Stick merges only the pull request of its own job.
- **Credits:** what the Stick and its helpers use from Start on. At the limit its GitHub tools close and a card asks
  whether to go on, by the same amount again. A run that goes on without GitHub gets three more model calls, then ends.
- **A new website** (patch 0167): `github_add_starter_site` puts the ready news site from `site-starters/news` on the
  job's branch in one commit, only in a repository that holds nothing but a README, a license and the like. When to offer
  a site, and what to say about credits and the host first, stands in the skill `skills/website`.
- **Stories for that site** (patch 0169, `stories.ts`): `write_story` needs no code job and gives a Stick nothing on GitHub.
  The engine itself writes one new file under `content/posts` on a branch of its own, lets the site's host try it, and
  merges it. It does so after the owner's yes on a card with the whole story, or without the card where the owner turned
  that on (`sticks_story_sites.live`) and the story has no doubt and is about nothing that the owner decides
  (`mayGoUp`). Only for a repository of the business's own that has the starter's `content/site.json`, never for a
  lent one. Until then nothing of a story is on GitHub. `POST /internal/stories/:id/down` takes one off again.
- `github_get_checks` also shows what a website's host (Vercel, say) put on the commit, so a Stick sees that a site could
  not be built.
- **Stop** ends the Stick's run. What is on the branch stays.

A company whose repo sends every branch or pull request live by itself (a preview site, say) gets that for a Stick's
draft too: that is set in their repo, not here.

`github_read_file` does not open files that usually hold passwords or keys (`.env`, `.pem` and the like; `holdsKeys`);
example files are fine.
