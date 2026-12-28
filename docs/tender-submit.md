# Tender submit lock

A Stick may fill in a tender on a portal (etenders.gov.za, plus `STICKS_TENDER_PORTALS`) and upload the files, but
the final Submit is locked until the owner approves (Ray 2026-12-06: owner only). The Stick calls `tenders_submit`;
it is a write, so the owner gets an Approve card. Approving opens one Submit for that Stick and portal for 15 minutes.

What the lock refuses on a portal page (`overlay/apps/sticks-engine/src/tender-submit-lock.ts`):
- a click on a Submit-like button, or on an element not shown in a snapshot of the current page (so a click
  right after navigating is refused until a snapshot names it);
- Enter or Return typed or filled into a field;
- any other step that is not a click, fill, type or upload.

The lock itself covers the browser tool only. Screen clicks and commands are held by the rule for every web page:
[web-steps.md](web-steps.md). By that rule every other button on a portal asks too; only the files the Stick puts there don't.

When the bid's last pack still misses something, the card has to say so: `tenders_submit` refuses until `still_open` names
every line of it, for the tender the `slug` says (`tender-open.ts`). A funder's own application form has no pack and goes
without.
