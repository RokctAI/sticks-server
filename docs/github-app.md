# GitHub for Sticks: the Sticks GitHub App

Ray (2026-12-06): Sticks use GitHub through one GitHub App, and not only for code. A company can point a Stick
at research or docs kept in a repo. Code: `overlay/apps/sticks-engine/src/github-app.ts`, patch
`0032-sticks-github-tools`.

## Create the App once (Ray)

On GitHub, go to the RokctAI organization, then Settings, Developer settings, GitHub Apps, New GitHub App.

- **Name:** Sticks (the URL name GitHub gives it, for example `sticks`, is the slug).
- **Homepage URL:** https://usesticks.com
- **Setup URL:** `https://<engine host>/internal/github/setup`. Tick "Redirect on update".
- **Callback URL / user authorization:** leave it empty. "Request user authorization (OAuth) during installation":
  off.
- **Webhook:** untick Active (none needed).
- **Repository permissions:** Contents read and write; Issues read and write; Pull requests read and write;
  Metadata read-only (GitHub sets this one).
- **Where can it be installed:** Any account (so every company can install it).

Then make a private key (button at the bottom of the App page). It downloads a `.pem` file.

## Give the engine three secrets

Put these files in the engine's secrets folder (the same place as `engine_secret`):

| File | What goes in it |
|---|---|
| `github_app_id` | The App ID number from the App page |
| `github_app_private_key` | The whole `.pem` file |
| `github_app_slug` | The App's URL name, for example `sticks` |

Without them the GitHub tools stay hidden from every Stick.

## Each company connects once

The company's owner or an admin opens the link from `GET /internal/github/install-link` (signed in). GitHub
asks which repos to give Sticks, then sends them back to `/internal/github/setup`. The engine checks the
signed state (one hour, tied to that company) and asks GitHub whether the installation is real before it saves
it in `sticks_github_installs`. The engine makes an installation token for each call (cached for up to an
hour), so nobody pastes a token and no Stick sees one.

A "Connect GitHub" button in the app needs a light-mode render for Ray's yes first. Until that's done, the link
comes from the route above.

## What a Stick can do

`github_list_repos`, `github_get_repo`, `github_read_file` (files come back as text, folders as lists),
`github_list_issues`, `github_get_issue`, `github_list_pull_requests` and `github_get_pull_request` run free.
`github_write_file`, `github_create_issue`, `github_comment_on_issue`, `github_create_pull_request` and
`github_merge_pull_request` ask the owner each time. Stick runs can only reach the repos the company picked.
