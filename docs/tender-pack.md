# From an accepted tender to a bid pack

After the owner taps Accept, the Stick reads the tender's documents, hands in a checklist and makes the pack. A person
checks it, signs it, prices it and hands it in.

| Tool | What it does | Where |
| --- | --- | --- |
| `tenders_read` | Lists the buyer's files with the standard forms in them and the lines that matter, each with file and page; reads on, finds words, shows a page as a picture. | `tender-files.ts` |
| `tenders_checklist` | Takes what the documents ask for. Plain code looks for each line's words on the page it names; a line that isn't there is given back. | `tender-pack.ts` |
| `tenders_pack` | One PDF: what the person does, the papers and what is missing, the buyer's own forms with the business's facts written in, the papers the business keeps. | `tender-pack.ts`, `tender-forms.ts` |

Rules that hold in code, not only in words:

- Only files that Pulsar names for a tender this business accepted are fetched (`api.sticks.tenders.files`). A site that
  refuses is said; no copy is looked for elsewhere.
- Files are opened in the sandbox (`sandbox/open-file-script.ts`), without network, 20 MB at most each.
- The forms are the buyer's own pages: SBD 1 forbids retyped ones. Only labels in `FACT_FIELDS` are filled in. Prices,
  signatures, dates, the tax PIN, ID numbers, yes or no, points and declarations have no field, so nothing can fill them.
- On SBD 1 only the part about the bidder is filled in; the buyer's contact boxes above it have the same labels.
- A fact for the forms that the Stick gives counts only when the owner wrote it in a message to that Stick (`tender-said.ts`): a model can make one up.
- Where the tender asks for ink or handwriting, nothing is typed unless the owner says that typed is fine.
- What a buyer asks of the document as a whole (initials on every page, no page taken out) stands on the cover with its page. The wording comes from the ~1,200 real packs described in `corporate` `tender/research/`.
- Marks on the cover (Ray 2026-12-28, "marking and completing"; `tender-marks.ts`): how many of the asked papers are ready;
  for each fact whether the text of a paper the business keeps shows it; the points the buyer gives, each held against its
  page, with the Stick's own guess, which is always called a guess, and whether that stays below the buyer's minimum.
- Earlier jobs and people stand in the pack only as the owner wrote them in the chat, and stay for the next bid.
- The business's facts and papers come from Pulsar only for who runs the business, or their Stick.

Kept: the checklist of each bid (`sticks_tender_packs`) and what the owner said for the forms, with references and people (`sticks_bid_facts`), by
business; both leave with it. The buyer's files are kept in memory for half an hour.

Not done: a form in a Word file is named, not filled in; an old `.doc` or `.xls` isn't opened.

## Trying it with a real model

`tests/test_tender_pack_talks.py` lets a model work from the owner's Accept to the pack on a made-up tender, with this engine's own tools and
prompt. Free test models: run "Live tool-use (Groq)" by hand with `tender_pack` filled in. The run prints every step and keeps the pack.
