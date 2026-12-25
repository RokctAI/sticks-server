# Platform skills

Know-how that Sticks Platforms writes for every Stick: how to do a job that follows outside rules, such as a B-BBEE
affidavit. A Stick reads a skill only when a job needs it, so a skill costs credits only then.

Each skill has its own folder, and every version of it stays there:

| File | What it holds |
|---|---|
| `skill.json` | name, the one line a Stick sees in its list, the version in use (`current`) and, for each version: its date, `rules_checked` (the day somebody last read the rules at the source), `check_every_days`, what changed, and the sources |
| `<version>.md` | what the Stick reads. English, plain words, no version number in it: owners never see versions |
| `<version>.rules.json` | optional: the numbers and forms that plain code works with, so a skill and its rules always move together |
| `evals.json` | made-up cases, honest and dishonest, played against a real model by `tests/test_role_evals.py` |

`python scripts/build_skills.py` turns the folder into `overlay/apps/sticks-engine/src/skills.generated.ts` (the engine
bundle can't read files). `tests/test_skills.py` fails when that file is out of date, when a released version was
edited, or when a skill's rules have no source.

## Changing a skill
1. Never edit a version that has been released. Copy it to a new number, change the copy, and add it to `skill.json`.
   Rules changed: a new first or second number. Only words changed: a new last number.
2. Read every rule at the government's own source, put that day in `rules_checked` and the pages in `sources`. A draft
   that is out for comment is not a rule.
3. When Pulsar already works a figure out, the skill never repeats it. A skill covers judgement and steps.
4. Rules checked again and nothing changed: only move `rules_checked` (allowed on a released version).

## The way back
- At once, on the running engine: `POST /internal/skills/version {"skill": "bbbee", "version": "1.0.0", "why": "..."}`
  with the engine secret. `{"version": null}` goes back to `current`. It is kept over a restart.
- For good: set `current` in `skill.json` to the older version and release the engine.

## Which version made what
The engine notes the version each time a Stick reads a skill, and what plain code made with it (`sticks_skill_uses`).
`GET /internal/skills/made?skill=bbbee&version=1.0.0` (engine secret) lists the work done with that version, so that
work done with a wrong rule can be found again. It holds no answers of the owner: only which Stick, when, and the file.

## When the rules are due for a check
`scripts/skills_due.py` runs every Monday (`.github/workflows/skill-rules.yml`). A skill whose `rules_checked` is older
than `check_every_days` becomes an item on the agent repo's work queue, once.
