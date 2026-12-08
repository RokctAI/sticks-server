# Tender submit lock

A Stick may fill in a tender on a portal (etenders.gov.za, plus `STICKS_TENDER_PORTALS`) and upload the files, but
the final Submit is locked until the owner approves (Ray 2026-12-06: owner only). The Stick calls `tenders_submit`;
it is a write, so the owner gets an Approve card. Approving opens one Submit for that Stick and portal for 15 minutes.

What the lock refuses on a portal page (`overlay/apps/sticks-engine/src/tender-submit-lock.ts`):
- a click on a Submit-like button, or on an element not shown in a snapshot of the current page (so a click
  right after navigating is refused until a snapshot names it);
- Enter or Return typed or filled into a field;
- any other step that is not a click, fill, type or upload.

Limit: the lock covers the browser tool only. A desktop, screen clicks (`computer_act`) or a shell on the Stick's
computer are not covered. The microVM sandbox work is meant to close that.
