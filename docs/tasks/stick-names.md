# Every Stick has a name of its own

Ray, 2026-12-24, on two Sticks called Ethan: "Can a stick pick a new name that no business has a stick of the same name? Then user will rename if they don't like name". Code: `stick-names.ts`, `names-stick.ts`, `hire-names.ts`, `two-ethans.ts`, `company-locale.ts`, patch 0103.

- **Who gets one:** every Stick the server makes, and every Stick that another Stick makes. A name an owner types, in the app or by telling a Stick, is always allowed and never changed.
- **Free:** no Stick in any business is called so, archived ones included, whatever the capitals or surname. A name is held 10 minutes for the Stick being made, so two made at once never get the same.
- **None free:** a name of another country, then one that the same owner doesn't see twice. A Stick is always made at once.
- **The country:** a name comes from the list of the business's own country, as the training pass read it from Pulsar (`businessCountry` in `company-locale.ts`); a country without a list, or one not known yet, gets South Africa's. So the first Stick of a new business, made before that pass, still gets a South African name.
- **The Names Stick** ("it get created when list is almost take and it adds more and get destroyed"): made when fewer than 10 names are free for a man or for a woman, looked at every 15 minutes. It asks the cheapest model at most three short questions on the platform's own key, until 40 are free, and is gone. It is no row among the Sticks, has no chat and no memory. If it couldn't fill the list the next is made an hour later. It isn't told which names there are; plain code drops doubles, rude words and words that aren't a name.
- **Both:** the Names Stick gives a name with one gender. The same name with the other gender in a later round makes it a name for both ("system changed to both"). Only the list knows "both": a Stick's description always says one of the two ("Yes as long as I don't see stick with both gender selected").
- **The two Ethans:** "The business one" gets another man's name once, at the first start of this version; the hub's stays. Its row in `sticks_name_changes` says it was done.
