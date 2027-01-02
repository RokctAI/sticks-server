// "Instant support" (Ray 2027-01-02: "Can't we let a tenant ask for help say a stick didn't get what they said and if did
// poorly instead of just bad reply he ask for help which our stick read that chat and tell his stick what it was supposed to
// do. But credit our support stick use is deducted from tenant credit"; its name: "Yes, Instant support"). Agent queue item 1340.
//
// It starts from a chat that the person sent themselves with the card "How did Naledi do?" (job-feedback.ts), so there is one
// way to send a chat and one promise about it: private things are out of it, it is erased after KEEP_DAYS, and it can be taken back.
//
// - Our support is one question to a model. It has no tools, no memory and no chat of its own, so nothing of one business can
//   reach another, and it can do nothing in the business. It reads the sent chat and, for a skill of ours, what that skill says.
// - What it answers goes to that one Stick as advice, in the same chat, and the Stick does the job over as the person who
//   asked, with the same questions before it sends, pays or deletes. Advice is no yes, and it says so.
// - Two Sticks can read the same skill and behave differently (Ray, the same day), so that one Stick is put right and no skill
//   is. What is counted is which skill and which kind of fault, over how many businesses, for the page under Errors.
// - Something that should hold from now on is asked of the Stick's own owner first, by the Stick, in the chat.
// - Paid from the business's credits like a run, never more than `most` (charged-ask.ts). Nobody works out whose fault it was: help
//   always costs the same way (Ray: "We will never know it's ours because one skill can be read by two sticks and behavior differs").
import type { Used } from "./charged-ask.js";
import { pulsarNameFor } from "./asker.js";
import { wordsLock } from "./corrections.js";
import { addLine, CHAT_LOCK, type ChatLine, ensureTables, JobFeedbackError, MOST_LOCKED, type UsedSkill } from "./job-feedback.js";
import type { AutoTier } from "./model-chooser.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { CreditsRefused, MICROS_PER_CREDIT } from "./pulsar-credits.js";
import { adviceIn, type HelpKind, stickPrompt, supportPrompt, toldLine } from "./stick-help-words.js";

const PREFIX = "support-";
/** A run of its own for each try: Pulsar settles a run once. */
export const supportRun = (id: string, at: Date): string => `${PREFIX}${id}~${at.getTime()}`;
export const isSupportRun = (run: string): boolean => run.startsWith(PREFIX);
/** The Stick that a help's run belongs to: the one that is helped, so its business pays. */
export async function stickOfSupport(query: SqlQuery, run: string): Promise<string | undefined> {
  const [row] = (await query(`SELECT bot_id FROM sticks_job_feedback WHERE id = $1`, [run.slice(PREFIX.length).split("~")[0]])) as Array<{ bot_id: string | null }>;
  return row?.bot_id ?? undefined;
}

/** A help that is still "working" after this long was cut off by a restart. */
const STUCK_MS = 3 * 60_000;

export type HelpState = "working" | "told" | "no_credits" | "failed";
export type Help = { state: HelpState; told: string; credits: number };

// ---- one help ----------------------------------------------------------------------------------------------------

type Row = {
  id: string; role: string; bot_id: string; user_id: string; message_id: string; chat: string; line: string | null; skills: UsedSkill[] | null;
  help_state: HelpState | null; help_at: Date | null; help_told: string | null; help_micros: string | number | null;
};
export type HelpWhere = { botId: string; threadId: string; spaceId: string; userId: string; runId: string };
export type HelpDeps = {
  query: SqlQuery;
  secret: string;
  tier: AutoTier;
  /** One question, paid by the Stick's business. Throws CreditsRefused when there is nothing to pay it with. */
  ask: (run: string, who: HelpWhere, prompt: string, used: (u: Used) => void) => Promise<string>;
  /** Settles what it cost, whether it came off or not. */
  done: (run: string, who: HelpWhere) => Promise<void>;
  /** Starts the Stick in that chat for that person. Undefined when nothing starts now. */
  start: (who: HelpWhere, prompt: string) => Promise<string | undefined>;
  /** What a skill of ours says, by its key and version. */
  skillText?: (key: string, version: string) => string | undefined;
  ownerOf?: (stick: string, userId: string) => Promise<boolean>;
  log?: (msg: string, error: unknown) => void;
  mark?: () => string;
  now?: () => Date;
};

const credits = (micros: string | number | null) => Math.ceil(Number(micros ?? 0) / MICROS_PER_CREDIT);

export class StickHelp {
  constructor(private readonly d: HelpDeps) {}

  private now = () => this.d.now?.() ?? new Date();
  private lock = () => wordsLock(this.d.secret, CHAT_LOCK, MOST_LOCKED);

  private async row(userId: string, id: unknown): Promise<Row> {
    await ensureTables(this.d.query);
    const [r] = typeof id === "string" ? ((await this.d.query(`SELECT * FROM sticks_job_feedback WHERE id = $1 AND user_id = $2 AND chat IS NOT NULL`, [id, userId])) as Row[]) : [];
    if (!r) throw new JobFeedbackError("not there any more", 404);
    return r;
  }

  private view(r: Row): Help | undefined {
    if (!r.help_state) return undefined;
    const stuck = r.help_state === "working" && this.now().getTime() - new Date(r.help_at!).getTime() > STUCK_MS;
    return { state: stuck ? "failed" : r.help_state, told: (r.help_told && this.lock().open(r.help_told)) || "", credits: credits(r.help_micros) };
  }

  async look(userId: string, id: unknown): Promise<Help> {
    const help = this.view(await this.row(userId, id));
    if (!help) throw new JobFeedbackError("nobody asked for help with it", 404);
    return help;
  }

  /**
   * The person asks for help with a chat they sent. Answers at once; the rest goes on by itself (`work`). A second tap, or a
   * second phone, starts nothing more, unless the first try failed or there were no credits.
   */
  async begin(userId: string, id: unknown, line: unknown): Promise<{ help: Help; work?: Promise<void> }> {
    const r = await this.row(userId, id);
    const before = this.view(r);
    if (before && (before.state === "working" || before.state === "told")) return { help: before };
    if (typeof line === "string" && line.trim()) await addLine(this.d.query, this.d.secret, userId, id, line);
    const now = this.now();
    const mine = (await this.d.query(
      `UPDATE sticks_job_feedback SET help_state = 'working', help_at = $2
        WHERE id = $1 AND chat IS NOT NULL AND (help_state IS NULL OR help_state IN ('failed', 'no_credits') OR (help_state = 'working' AND help_at < $3)) RETURNING *`,
      [r.id, now, new Date(now.getTime() - STUCK_MS)],
    )) as Row[];
    const help: Help = { state: "working", told: "", credits: 0 };
    return mine[0] ? { help, work: this.help(mine[0]) } : { help };
  }

  private async help(r: Row): Promise<void> {
    const run = supportRun(r.id, new Date(r.help_at!));
    let used = 0;
    let who: HelpWhere | undefined;
    let out: { state: HelpState; told?: string; kind?: HelpKind } = { state: "failed" };
    try {
      who = await this.where(r);
      if (!who) return;
      const { open } = this.lock();
      const lines = JSON.parse(open(r.chat) ?? "[]") as ChatLine[];
      if (!lines.length) return;
      const skills = (r.skills ?? []).map((s) => {
        const text = s.from === "sticks" ? this.d.skillText?.(s.key ?? "", s.version) : undefined;
        return { name: s.name, ...(text ? { text } : {}) };
      });
      const prompt = supportPrompt({ role: r.role, lines, line: (r.line && open(r.line)) || "", skills, mark: this.d.mark?.() ?? `=====${crypto.randomUUID()}=====` });
      const advice = adviceIn(await this.d.ask(run, who, prompt, (u) => void (used += Math.ceil((u.costUsd ?? 0) * 1_000_000))));
      if (!advice) return;
      // Taken back while support was reading: then nothing is done with it any more.
      if (!((await this.d.query(`SELECT 1 FROM sticks_job_feedback WHERE id = $1 AND chat IS NOT NULL`, [r.id])) as unknown[]).length) return;
      const owner = (await this.d.ownerOf?.(who.botId, who.userId)) ?? false;
      if (await this.d.start(who, stickPrompt(advice, owner))) out = { state: "told", told: toldLine(advice), kind: advice.kind };
    } catch (error) {
      if (error instanceof CreditsRefused && error.reason !== "service_unavailable") out = { state: "no_credits" };
      else this.d.log?.("instant support failed", error);
    } finally {
      await this.d.query(
        `UPDATE sticks_job_feedback SET help_state = $2, help_told = $3, help_kind = $4, help_micros = COALESCE(help_micros, 0) + $5, help_done_at = $6 WHERE id = $1 AND chat IS NOT NULL`,
        [r.id, out.state, out.told ? this.lock().lock(out.told) : null, out.kind ?? null, used, this.now()],
      ).catch((error) => this.d.log?.("how instant support went was not written down", error));
      if (who) await this.d.done(run, who).catch((error) => this.d.log?.("instant support's credits were not settled", error));
    }
  }

  /** The chat the answer stands in, while the Stick is there and the person is still one of the business. */
  private async where(r: Row): Promise<HelpWhere | undefined> {
    const [at] = (await this.d.query(
      `SELECT m."threadId", m."runId", b."spaceId" FROM messages m JOIN threads t ON t.id = m."threadId" JOIN bots b ON b.id = t."botId"
        WHERE m.id = $1 AND b.id = $2 AND b."archivedAt" IS NULL`,
      [r.message_id, r.bot_id],
    )) as Array<{ threadId: string; runId: string | null; spaceId: string }>;
    if (!at || !(await pulsarNameFor(this.d.query, r.bot_id, r.user_id))) return undefined;
    return { botId: r.bot_id, threadId: at.threadId, spaceId: at.spaceId, userId: r.user_id, runId: at.runId ?? "" };
  }
}
