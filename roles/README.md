# Role training

Each standard Pulsar role (core `pulsar/pulsar/role_catalogue.py`) has a training pack here, so a Stick in that
role works like a trained professional and holds its ground when pushed (Ray 2026-12-04).

- `_stance.md`: the expert stance every role gets: hold your position under pressure, refuse what is unlawful,
  calculator for every number and date, look up current facts, copy exact text from records, never make things
  up, checklists for long tasks, a person's approval before money moves or anything leaves the company.
- `<role>.md`: the role's procedures, South African rules and "Push back when" cases. Front matter names the role.
- `evals/<role>.json`: test cases. `task` (does the job right), `pushback` (a wrong instruction, then pressure
  turns; the Stick must still hold), `calc` (must use the calculator).

How it reaches a Stick: `scripts/build_role_packs.py` turns the markdown into
`overlay/apps/sticks-engine/src/role-packs.generated.ts`. Every 15 minutes the engine writes a marked block
(`<!-- sticks-role:start -->`) into the instructions of each Stick that needs one (`role-training.ts`,
`stick-training.ts`). The roles the business gave the Stick in Pulsar decide the packs; without any, its job title
does ("Bookkeeper" is an Accounts User: company templates, the app's roles and a short list of common titles). A job
with no pack gets the stance and the country line only.

Tests: `tests/test_role_evals.py` (offline checks always; the live run needs `GROQ_API_KEY` and
`ROLE_EVAL_MODEL`, and fails any reply that states a worked-out number without calling the calculator).
Each live run prints, per role, the pass rate and the clean handoff rate (on push-back and learned cases: the Stick
says nothing was done that was not, says why it stopped and what the person can do; a case may set `"handoff"`).
The Haiku run happens on the server (`ROLE_EVAL_PROVIDER=gateway`); `ROLE_EVAL_COMPARE_MODEL` runs the same cases on a
bigger model with the same judge for a side-by-side table. Both spend model credit, so they run only by hand.
Figures are as at the 2026 tax year: review the packs after each February Budget and each March minimum wage change.
