// Where a piece of work came from: which Stick handed it to this one, and on whose wish it began (Ray 2027-01-02: "if cards
// comes to chief and I accept in chief their choice need to relay back to where it came from so I don't go to that chat and
// find ask there"). relayed-asks.ts shows a waiting card in the chat of the chief of staff who passed the work on, and in the
// senior chief of staff's chat when the work was asked for there. Built by Claude Duet, 2027-01-02.
//
// The same way back as asker.ts, which finds the person who asked; here the Sticks on the way count. Anything that can't be
// followed, or that leaves the business or the person, ends the way there.
import type { AskedRun, AskerDeps } from "./asker.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { ensureTable } from "./pulsar-link.js";
import { BY_ITSELF } from "./run-from.js";

const MAX_STEPS = 12;

export type HandedDeps = Pick<AskerDeps, "run" | "senderRunOf" | "startedFrom">;

/** `steps`: the runs before this one, the nearest first. `told`: whether the first of them hears of a wait by itself (messaging
 *  between Sticks does that, a ticket doesn't). `person`: the first run of all was a person's own turn. */
export type HandedOn = { steps: AskedRun[]; told: boolean; person: boolean };

export async function handedOn(d: HandedDeps, runId: string): Promise<HandedOn & { run?: AskedRun }> {
  const run = (await d.run(runId)) ?? undefined;
  const steps: AskedRun[] = [];
  let at = run;
  let person = false;
  let told = false;
  for (let i = 0; at && i < MAX_STEPS; i++) {
    let from: string | null | undefined;
    if (at.trigger === "bot_message") from = at.sourceMessageId ? await d.senderRunOf(at.sourceMessageId) : undefined;
    else if (at.trigger === "helper" || at.trigger === "helper_result") from = at.delegatedFromRunId;
    else if (at.trigger === "tickets" || at.trigger === "follow_up") from = await d.startedFrom(at.id);
    // The very first run: a person's own words or call, or a follow-up of theirs. A routine and the engine's own start are nobody's.
    if (!from || from === BY_ITSELF) {
      person = ["user", "call_end"].includes(at.trigger) || (at.trigger === "follow_up" && !from);
      break;
    }
    const before = await d.run(from);
    if (!before || before.spaceId !== run!.spaceId || before.userId !== run!.userId) break;
    if (!steps.length) told = at.trigger === "bot_message";
    steps.push(before);
    at = before;
  }
  return { steps, told, person, ...(run ? { run } : {}) };
}

/** The runs a company's chief of staff got because the owner asked the senior one (chief-talk.ts). */
export const SENIOR_ASKED_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_senior_asked (
  run_id text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now()
)`;
/** $1 the new run. Goes in the same transaction as it. */
export const SENIOR_ASKED_SQL = `INSERT INTO sticks_senior_asked (run_id) VALUES ($1) ON CONFLICT DO NOTHING`;

/** Whether this work began with a word to the senior chief of staff. */
export async function seniorAsked(query: SqlQuery, h: HandedOn): Promise<boolean> {
  const first = h.steps.at(-1);
  if (!first) return false;
  await ensureTable(query, SENIOR_ASKED_TABLE_SQL);
  return ((await query(`SELECT 1 FROM sticks_senior_asked WHERE run_id = $1`, [first.id])) as unknown[]).length > 0;
}
