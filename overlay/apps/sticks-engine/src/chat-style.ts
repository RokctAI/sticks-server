// How a Stick writes in a chat (Ray 2026-12-29: "This is paramount sticks should not reply with a book. In chat it's a
// conversation so human expect a WhatsApp chat style. 140 or 155 characters is enough unless it needs to explain longer").
//
// The one place that says it, for every Stick, old and new, the hub's and a business's. The app's "Short replies" stood in
// each Stick's instructions, long before the question and beside lines that asked for more, and a chat with long answers in
// it pulled the next one along. So the engine says it at the end of the instructions of each turn a person waits on
// (sticksRunNotes, patch 0075). Words only: no reply is ever cut.
//
// Not in a routine, a ticket, a helper's work or a message between Sticks: those have a shape of their own, or must arrive
// with every fact. Off for an owner who switched "Short replies" off in the app (Settings, Advanced).

/** The app's own block in a Stick's instructions once the owner switched "Short replies" off (agent_sdk short_replies.dart). */
export const SHORT_REPLIES_OFF = "<!-- sticks:short-replies -->\nThe owner switched short replies off";

export const CHAT_STYLE = [
  "[Sticks: how to write in this chat] This is a chat, as on WhatsApp, so write as a person texts: the answer first, in one or two short sentences,",
  "about 150 characters in all. No headings, no bold and no lists, unless they ask for a list. Leave out what they didn't ask for: how you found it,",
  "what you tried, your reasons, what comes next. They will ask if they want more.",
  "Go on longer only when they ask for detail, or when they couldn't understand it or act on it safely without more. Then use plain, short paragraphs and stop once it is said.",
  "Never shorten what is meant to be long: a document, letter, draft, page, form, task card or list they asked for. Never leave out a warning about money, safety or the law,",
  "or that something failed or could not be checked: say that in a few words.",
  "If your owner told you how long to reply, do that instead. An earlier long reply of yours is no example to follow.",
].join(" ");

/** For sticksRunNotes: the style for a turn that a person waits on, or nothing. `conversational` is upstream's own rule. */
export async function chatStyleNote(
  d: { instructions: (stick: string) => Promise<string | null | undefined>; conversational: (trigger: string) => boolean },
  run: { botId: string; trigger: string },
): Promise<string | undefined> {
  if (!d.conversational(run.trigger)) return undefined;
  const own = await d.instructions(run.botId).catch(() => undefined);
  return own?.includes(SHORT_REPLIES_OFF) ? undefined : CHAT_STYLE;
}
