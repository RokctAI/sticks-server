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
`overlay/apps/sticks-engine/src/role-packs.generated.ts`. When an admin sets up a Stick's Pulsar account with a
role, the engine writes a marked block (`<!-- sticks-role:start -->`) into the Stick's instructions
(`role-training.ts`). Several roles: pass "Accounts User, Sales User". A tenant's own role gets the stance only.

Tests: `tests/test_role_evals.py` (offline checks always; the live run needs `GROQ_API_KEY` and
`ROLE_EVAL_MODEL`, and fails any reply that states a worked-out number without calling the calculator).
Figures are as at the 2026 tax year: review the packs after each February Budget and each March minimum wage change.
