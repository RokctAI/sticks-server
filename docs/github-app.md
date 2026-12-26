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
asks which repos to give Sticks, then sends them back to `/internal/github/setup`. Before saving it in
`sticks_github_installs`, the engine runs four checks:

- the signed state (one hour, tied to the company the admin is signed into);
- the sign-in code, exchanged for the installer's token, with the installation id having to be in that person's
  own `GET /user/installations` list (ids are sequential, so the id in the URL is never trusted on its own);
- that the person manages it: it is on their own GitHub account, or they are an admin of every repo it covers. That
  list also holds accounts where they may only read one repo;
- that the installation isn't already connected to another company. The engine makes an installation token for each call (cached for up to an
hour), so nobody pastes a token and no Stick sees one.

A "Connect GitHub" button in the app needs a light-mode render for Ray's yes first. Until that's done, the link
comes from the route above.

## What a Stick can do

Like a Claude thread (Ray 2026-12-07): the company gives the App all its repos, and each Stick attaches only the
ones it needs with `github_attach_repo` (and `github_detach_repo`). Every other tool works only on attached repos.
`github_list_repos` shows all the company's repos and marks the attached ones. The chat shows a one-line note,
"Added owner/repo to this chat", when a Stick attaches one.

`github_list_repos`, `github_get_repo`, `github_read_file` (files come back as text, folders as lists),
`github_list_issues`, `github_get_issue`, `github_list_pull_requests` and `github_get_pull_request` run free.
`github_write_file`, `github_create_issue`, `github_comment_on_issue`, `github_create_pull_request` and
`github_merge_pull_request` ask the owner each time. A merge asks in "Never ask" too, and its card has no "Always
allow" (patch 0125). `github_write_file` writes only on a branch of its own, never on the repository's main one. `github_read_file` does not open files that usually hold
passwords or keys (`.env`, `.pem` and the like; `holdsKeys`); example files are fine. Stick runs can only reach the repos the company picked.
