# A press in a web page waits for the person's yes

Agent queue item 1157. A Stick with a browser of its own may be signed in there to somebody's webmail or shop. What it does
in a page asks as the same step does through a connected app (`overlay/apps/sticks-engine/src/web-steps.ts`, patch 0137).

**No Stick has such a browser today.** The live computers are the sandbox helper's, without a screen (`helper-computer.ts`),
so `browser_act` and `computer_act` are never offered. This has to be in before one gets it.

| Free | Asks each time |
|---|---|
| reading, opening an address, a link, a tab, a row | every button, menu item and switch, whatever it is called |
| filling in, choosing, ticking | a link, tab or tick whose name says it does something ("Unsubscribe", "I agree") |
| typing in a search box, Enter there too | Enter or Tab typed into another field; a file put on a page; a kind of step nobody has judged yet |

- The KIND of thing decides, never the page's words: they can add a question, not take one away.
- It asks in Ask, Auto and Never ask. No saved rule passes it, and the checker of Auto is never asked: a press counts among
  the steps a checker can't OK, whatever is decided about the others (sticks-server #495).
- The card shows the names, the site and what is filled in. No name, or a text too long to read there: no yes on the card.
- After the yes the page is read again; another address, name or text and nothing is pressed.
- A no holds for that press. The Stick may go on reading and filling in.
- Paying keeps its own card with the amount, and asks in Never ask now as well.
- After the yes, a press whose name says that it sends, orders or deletes gets the second look too (`second-look.ts`).
- Clicks and keys on the screen are refused while a web page is open there (they name nothing a person could say yes to).
- A command on such a computer asks, unless it plainly only looks at files: a command could work the same browser.

What is left for the day a Stick gets its own browser stands in the agent queue.
