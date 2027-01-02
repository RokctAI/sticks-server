// A person's yes counts for a record as the card showed it (agent queue item 760).
//
// Between a Stick's question ("Make sales invoice INV-0142 final: for Sipho Nkosi, R2,450.00?") and the yes, somebody
// else can change that record. The yes would then make the changed one final. So the record is read once more just before
// the step runs, and put in the same words. When these differ from the card's, or it can't be read, nothing is done, and
// the Stick asks again with what the record says now.
//
//   - Only for making a record in Pulsar final, for cancelling one and for sending a quote or an invoice (send-paper.ts).
//     That can't be taken back.
//   - What is compared is the card's own line (`about`): whom it is for and how much.
//   - A step nobody was asked about, because of a rule or an "always" of the person, goes on as before.
import { type Args, askWords, finalStep, type Look } from "./ask-words.js";

type Block = Record<string, unknown>;
export type AsShownDeps = {
  /** The blocks of the messages this run wrote in its chat, the newest message first. */
  chat: () => Promise<unknown[]>;
  look: Look;
};
export type Step = { stick: string; thread: string; run: string; tool: string; args: Args };

/** The newest card in which this run asked for this very step: its line, and what the person picked. */
function cardFor(chat: unknown[], step: string): { about: string; answer: unknown } | undefined {
  for (const blocks of chat) {
    for (const b of (Array.isArray(blocks) ? [...(blocks as Block[])] : []).reverse()) {
      if (b?.kind !== "ask" || !b.approvalEffectId || typeof b.about !== "string") continue;
      if (b.about === step || b.about.startsWith(`${step}: `) || b.about.startsWith(`${step} (`)) return { about: b.about, answer: b.answer };
    }
  }
  return undefined;
}

/** Why the step can't go on under the yes that was given, for the Stick to read. Undefined: it can. */
export async function changedSinceAsked(deps: AsShownDeps, at: Step): Promise<string | undefined> {
  const step = finalStep(at.tool, at.args);
  if (!step || !at.run) return undefined;
  const card = cardFor(await deps.chat(), step);
  if (!card || card.answer === "always") return undefined;
  const now = await askWords({ ...at, text: "", detail: "", reason: "" }, deps.look);
  if (now.about === card.about && now.yes) return undefined;
  if (!now.about.startsWith(step)) return "I couldn't read this record again just before the step, so it was not run: the person said yes to what they saw. Nothing changed. Try again in a moment; they get a new question.";
  return `This record was changed after the person said yes, so the step was not run. They said yes to: "${card.about}". Now it is: "${now.about}". Tell them in plain words what is different and run the step again: they get a new question with what it says now.`;
}
