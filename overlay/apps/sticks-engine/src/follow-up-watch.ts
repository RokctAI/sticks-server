// Waiting on replies (idea borrowed from Inbox Zero's reply tracking; our own code). Once an owner says the chief of
// staff may check their mailbox by itself (mailbox-check.ts), it gets this weekday routine: it lists emails the owner sent
// 3 to 14 days ago that nobody answered (gmail_awaiting_reply) and offers a short, polite follow-up for the ones that
// matter. The drafts are shown in the chat; nothing is sent without the owner's yes there.
export const FOLLOW_UP_NAME = "Waiting on replies";
/** Weekdays, 10:00 local: after the morning brief, when people are at their desks. */
export const FOLLOW_UP_CRON = "0 10 * * 1-5";

export const FOLLOW_UP_PROMPT = [
  "Waiting on replies. Call gmail_awaiting_reply to find emails the owner sent 3 to 14 days ago that nobody answered.",
  "Skip anything that needs no answer (thank-yous, receipts, mail to the owner's own team, newsletters the owner sent)",
  "and anything you already offered a follow-up for (check your memory under 'Follow-ups offered').",
  "For the rest that matter (quotes, invoices, tenders, proposals, questions to customers or suppliers), draft a short",
  "polite follow-up in the owner's voice, and show them together in one message, numbered, asking which to send. In this",
  "check you only read and cannot send. When the owner answers here in the chat, that is a new turn: then send the ones",
  "they picked with gmail_send, each as a reply in its own thread. Save what you offered under 'Follow-ups offered'. If",
  "nothing needs a follow-up, say nothing. Never send without the owner's yes.",
].join(" ");
