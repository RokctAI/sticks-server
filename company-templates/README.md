# Company templates

A company template is a ready-made team for one kind of business that runs well with Sticks (Ray 2026-12-10).
It names the roles, who reports to whom, the plugins each role uses and a few starter routines.

How it is used (Sticks facts in RokctAI/agent `.rokct/decision_log.md`):
- The owner picks a template. Nothing creates Sticks on its own.
- The chief of staff offers the templates once in chat (all plans are in its memory, `company-templates.md`). The owner picks; the chief of staff never picks. `applyCompanyTemplate` can also write the pick the chief of staff Stick's instructions as a marked block
  (`<!-- sticks-company:start -->`, `company-templates.ts`). The chief of staff uses it as a hiring plan: it asks
  HR (or makes HR first) to hire one role at a time, when there is work for it. Only the chief of staff and HR
  make Sticks (sticks-server #215).
- A dev team is one lead plus up to 3 helpers per project (#216).
- Price never changes with the number of Sticks: they all share the plan's credits.
- Roles named in `Role:` lines are Pulsar roles with a training pack in `roles/`; any other role gets the stance only.

Build: `python scripts/build_company_templates.py` writes
`overlay/apps/sticks-engine/src/company-templates.generated.ts`. `tests/test_company_templates.py` fails when it is
out of date or a template is malformed.

Left out on purpose: delivery (people do the core work) and accounting practices (Ray 2026-12-10: "tricky").
