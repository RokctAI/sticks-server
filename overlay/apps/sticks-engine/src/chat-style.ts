// How a Stick writes in a chat (Ray 2026-12-29: "This is paramount sticks should not reply with a book. In chat it's a
// conversation so human expect a WhatsApp chat style. 140 or 155 characters is enough unless it needs to explain longer").
//
// The one place that says it, for every Stick, old and new, the hub's and a business's. The app's "Short replies" stood in
// each Stick's instructions, long before the question and beside lines that asked for more, and a chat with long answers in
// it pulled the next one along. So the engine says it at the end of the instructions of each turn a person waits on
// (sticksRunNotes, patch 0075). Words only: no reply is ever cut.
//
// Not in a routine, a ticket, a helper's work or a message between Sticks: those have a shape of their own, or must arrive
// with every fact. But in the turn where a Stick passes another's answer on to its person (Ray 2027-01-02, on a message of eight
// sentences about a card that waits). Off for an owner who switched "Short replies" off in the app (Settings, Advanced).

/** The app's own block in a Stick's instructions once the owner switched "Short replies" off (agent_sdk short_replies.dart). */
export const SHORT_REPLIES_OFF = "<!-- sticks:short-replies -->\nThe owner switched short replies off";

export const CHAT_STYLE = [
  "[Sticks: how to write in this chat] This is a chat, as on WhatsApp, so write as a person texts: the answer first, in one or two short sentences,",
  "about 150 characters in all, with the names, amounts and dates that answer them. No headings, no bold and no lists. Leave out how you found it, what you tried",
  "and what comes next: they will ask if they want more. Three things matter more than being short.",
  "(1) Danger: when what they want is unsafe, against the law or can cost them, don't go along with it. Say that first, why, and the right way to do it instead, in as many sentences as it takes.",
  "(2) What went wrong: when a tool failed or you couldn't check something, say what, and the one thing they can do about it.",
  "(3) What they want whole: when they ask you to explain something, for detail or for a list, give all of it now, not an offer to do it, in plain, short paragraphs.",
  "A document, letter, draft, page, form or task card is written whole too.",
  "If your owner told you how long to reply, do that instead. An earlier long reply of yours is no example to follow.",
].join(" ");

/** Upstream's words (bot-messages.prompt.ts) in a turn that ends with a message to the person. */
export const RELAYS = "Relay it to the user now";

/** For sticksRunNotes: the style for a turn that a person waits on, or nothing. `conversational` is upstream's own rule. */
export async function chatStyleNote(
  d: { instructions: (stick: string) => Promise<string | null | undefined>; conversational: (trigger: string) => boolean },
  run: { botId: string; trigger: string; prompt?: string },
): Promise<string | undefined> {
  if (!d.conversational(run.trigger) && !(run.trigger === "bot_message" && run.prompt?.includes(RELAYS))) return undefined;
  const own = await d.instructions(run.botId).catch(() => undefined);
  return own?.includes(SHORT_REPLIES_OFF) ? undefined : CHAT_STYLE;
}
