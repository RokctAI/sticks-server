// A job from another business of the same owner stops at its credits and asks (agent queue item 1310; Ray 2027-01-02: "Yes
// limit per job"). Those jobs can come without a press, and every Stick uses one AI balance.
//
// - Pulsar says with each job how many credits its work may use (core pulsar/business_jobs.py, the owner's choice).
// - What counts is every model call of every run that works on it: the chief of staff's, those of the Sticks it passes work to, their
//   helpers, tickets and pushes. Each run is followed back to the one that started it, as asker.ts does, until one is known.
//   What a person asks a Stick meanwhile is theirs, not the job's.
// - At the limit one card asks the chief's owner whether to go on. The runs get a few more model calls to say where they got
//   to, a new run gets none. "Go on" gives the job the same amount again. Pulsar shows in the room that the job waits.
// - The limit of a Stick's own day (day-limit.ts) stands beside it.
import type { AskerDeps } from "./asker.js";
import { GO_ON, saysGoOn, STOP_FOR_NOW } from "./day-limit.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { MICROS_PER_CREDIT } from "./pulsar-credits.js";
import { ensureTable } from "./pulsar-link.js";
import { KEEP_JOB_RUN_SQL, ROOM_JOB_RUNS_TABLE_SQL, ROOM_JOBS_TABLE_SQL } from "./room-job-credits-tables.js";
import { BY_ITSELF } from "./run-from.js";
import type { Lead, PostedAsk } from "./tender-asks.js";

export const ROOM_LIMIT_TASK = "A job from another business used its credits and asks whether to go on (posted without a model turn)";
/** When Pulsar names no number: as its own default. */
export const DEFAULT_JOB_CREDITS = 200;
const MOST_CREDITS = 10_000;
const CREDITS_PER_USD = 1_000_000 / MICROS_PER_CREDIT;
/** A call whose price is not known counts as one credit (day-limit.ts). */
const UNPRICED_USD = MICROS_PER_CREDIT / 1_000_000;
/** Model calls a run gets after the limit, to say where it got to. */
const LAST_CALLS = 3;
/** How far a run is followed back (asker.ts). */
const MAX_STEPS = 12;

type Row = {
  org_id: string; job: string; bot_id: string; user_id: string; title: string; task_id: string; credits: number; add_credits: number;
  state: "working" | "limit" | "stopped" | "done"; limit_run_id: string | null; limit_message_id: string | null;
};
type At = { org: string; job: string };
export type KeepRun = { sql: string; values: string[] };

export type RoomJobCreditsDeps = {
  query: SqlQuery;
  asker: Pick<AskerDeps, "run" | "senderRunOf" | "startedFrom">;
  isAdmin: (stick: string, userId: string) => Promise<boolean>;
  postAsk: (stick: Lead, text: string, detail: string, actions: Array<{ id: string; label: string }>, task: string) => Promise<PostedAsk | undefined>;
  postNote: (stick: Lead, text: string) => Promise<void>;
  closeAsk: (a: { runId: string; messageId: string; answer: string }) => Promise<void>;
  /** Starts the chief of staff; `keep` is written with its run. */
  startStick: (stick: Lead, prompt: string, keep: KeepRun) => Promise<void>;
  /** Keeps the brief as a task, encrypted as all of them are, and gives it back. */
  keepBrief: (stick: Lead, prompt: string) => Promise<string>;
  brief: (taskId: string) => Promise<string | undefined>;
  /** Tells Pulsar that the job waits for its owner (the credits it used), or no longer (0). */
  tell: (stick: string, job: string, used: number) => Promise<void>;
};

/** Pulsar's number, or the default: never no limit. Pure; tested. */
export const jobCredits = (v: unknown): number => (typeof v === "number" && Number.isInteger(v) && v > 0 && v <= MOST_CREDITS ? v : DEFAULT_JOB_CREDITS);

const NEARLY = "[Automated message from Sticks, not from your owner] This job from another business has nearly used the credits it was given. Finish the step you are on and start nothing new. If you are the chief of staff, hand in what is ready with business_job.";
const LIMIT = "[Automated message from Sticks, not from your owner] This job from another business has used the credits it was given. A card asks the owner whether it should go on. If you are the chief of staff and the whole work is ready, hand it in now with business_job. Otherwise reply in one or two short sentences: what is finished and what is left. Then stop, and don't ask whether to go on.";
const wentOn = (n: number, prompt: string) => `Your owner said you may go on with this job, for about ${n} credits more. Carry on from where you stopped. The job was:\n\n${prompt}`;
export const STOPPED_NOTE = "I've stopped this job. It stays open under Other businesses, where you can end it.";

class RoomJobLimit extends Error {
  /** Patch 0018: final, so no other model is tried and the message ends the run. */
  readonly sticksTerminal = true;
  constructor() {
    super("I've stopped, because this job used the credits it was given.");
  }
}

type Seen = { at: At | undefined; called: boolean; last: number | undefined; note?: string; told: Set<string> };

export class RoomJobCredits {
  private readonly runs = new Map<string, Seen>();
  constructor(private readonly d: RoomJobCreditsDeps) {}

  private async ready(): Promise<void> {
    await ensureTable(this.d.query, ROOM_JOBS_TABLE_SQL);
    await ensureTable(this.d.query, ROOM_JOB_RUNS_TABLE_SQL);
  }
  private async row({ org, job }: At): Promise<Row | undefined> {
    return ((await this.d.query(`SELECT * FROM sticks_room_jobs WHERE org_id = $1 AND job = $2`, [org, job])) as Row[])[0];
  }
  /** Changes a job only while it stands in one of these states: undefined for whoever came second. */
  private async move(r: Row, from: Array<Row["state"]>, set: string, values: unknown[] = []): Promise<Row | undefined> {
    return ((await this.d.query(`UPDATE sticks_room_jobs SET ${set} WHERE org_id = $1 AND job = $2 AND state = ANY($3::text[]) RETURNING *`, [r.org_id, r.job, from, ...values])) as Row[])[0];
  }
  private async chief(r: Row): Promise<Lead | undefined> {
    const [bot] = (await this.d.query(`SELECT id, "spaceId" FROM bots WHERE id = $1 AND "archivedAt" IS NULL`, [r.bot_id])) as Array<{ id: string; spaceId: string }>;
    return bot ? { ...bot, userId: r.user_id } : undefined;
  }
  /** Credits the job used so far. */
  async used({ org, job }: At): Promise<number> {
    const rows = (await this.d.query(
      `SELECT COALESCE(SUM(COALESCE(u."costUsd", $3::float8)), 0) AS usd FROM usage_records u
        WHERE EXISTS (SELECT 1 FROM sticks_room_job_runs j WHERE j.org_id = $1 AND j.job = $2 AND j.run_id IN (u."runId", u."parentRunId"))`,
      [org, job, UNPRICED_USD],
    )) as Array<{ usd: number | string }>;
    return Number(rows[0]?.usd ?? 0) * CREDITS_PER_USD;
  }

  /** A brief, or the changes to it: starts the chief of staff. What earlier rounds used counts. */
  async begin(org: string, stick: Lead, job: string, title: string, credits: number, prompt: string): Promise<void> {
    await this.ready();
    const task = await this.d.keepBrief(stick, prompt);
    const [r] = (await this.d.query(
      `INSERT INTO sticks_room_jobs (org_id, job, bot_id, user_id, title, task_id, credits, add_credits) VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
       ON CONFLICT (org_id, job) DO UPDATE SET bot_id = EXCLUDED.bot_id, user_id = EXCLUDED.user_id, task_id = EXCLUDED.task_id, state = 'working' RETURNING *`,
      [org, job, stick.id, stick.userId, title, task, credits],
    )) as Row[];
    const used = await this.used({ org, job });
    if (r && used >= r.credits) return this.atLimit(r, used);
    await this.start(stick, { org, job }, prompt);
  }
  private start(stick: Lead, { org, job }: At, prompt: string): Promise<void> {
    return this.d.startStick(stick, prompt, { sql: KEEP_JOB_RUN_SQL, values: [org, job] });
  }

  /** The work went back: the job needs no more, and its card goes. */
  async handedIn(org: string, job: string): Promise<void> {
    await this.ready();
    const r = await this.row({ org, job });
    if (r && (await this.move(r, ["working", "limit", "stopped"], "state = 'done'")) && r.state === "limit") await this.closeCard(r, STOP_FOR_NOW.label);
  }

  /** The job a run works on: its own row, or that of the run it came from. */
  private async jobOf(runId: string): Promise<At | undefined> {
    await this.ready();
    const first = await this.d.asker.run(runId);
    let at = first;
    for (let step = 0; at && step < MAX_STEPS; step++) {
      const [known] = (await this.d.query(`SELECT org_id AS org, job FROM sticks_room_job_runs WHERE run_id = $1`, [at.id])) as At[];
      if (known) {
        if (at.id !== runId) await this.d.query(KEEP_JOB_RUN_SQL, [runId, known.org, known.job]);
        return known;
      }
      let from: string | null | undefined;
      if (at.trigger === "bot_message") from = at.sourceMessageId ? await this.d.asker.senderRunOf(at.sourceMessageId) : undefined;
      else if (at.trigger === "helper" || at.trigger === "helper_result") from = at.delegatedFromRunId;
      else if (at.trigger === "tickets" || at.trigger === "follow_up") from = await this.d.asker.startedFrom(at.id);
      if (!from || from === BY_ITSELF) return undefined;
      const before = await this.d.asker.run(from);
      at = before && before.spaceId === first!.spaceId ? before : null;
    }
    return undefined;
  }

  /** Before each model call of a run (engine.ts). Throws to end the run. */
  async beforeCall(runId: string | undefined): Promise<void> {
    if (!runId) return;
    let seen = this.runs.get(runId);
    if (!seen) this.runs.set(runId, (seen = { at: await this.jobOf(runId), called: false, last: undefined, told: new Set() }));
    if (!seen.at) return;
    const r = await this.row(seen.at);
    if (!r) return;
    if (r.state === "working" || r.state === "done") {
      const used = await this.used(seen.at);
      if (used < r.credits) {
        if (r.state === "working" && used >= r.credits * 0.8) seen.note = NEARLY;
        seen.called = true;
        seen.last = undefined;
        return;
      }
      await this.atLimit(r, used);
    }
    seen.last ??= seen.called ? LAST_CALLS : 0;
    seen.note = LIMIT;
    if (seen.last-- <= 0) throw new RoomJobLimit();
  }

  /** For sticksTurnSteers (patch 0071): each note once per run. */
  steer = ({ runId }: { runId: string }): string | undefined => {
    const seen = this.runs.get(runId);
    if (!seen?.note || seen.told.has(seen.note)) return undefined;
    seen.told.add(seen.note);
    return seen.note;
  };

  /** For runFinishedHooks: the run is over. */
  finished = (e: { runId: string }): void => void this.runs.delete(e.runId);

  private async atLimit(r: Row, used: number): Promise<void> {
    // The row is the claim: runs that reach it together make one card.
    const now = await this.move(r, ["working"], "state = 'limit', limit_run_id = NULL, limit_message_id = NULL");
    if (!now) return;
    const stick = await this.chief(r);
    const posted = stick && (await this.d
      .postAsk(stick, `I've used ${Math.round(used)} credits on the job "${r.title || "from your other business"}". Should I go on?`, `It isn't finished yet. If you say yes, I can use about ${r.add_credits} more.`, [{ ...GO_ON }, { ...STOP_FOR_NOW }], ROOM_LIMIT_TASK)
      .catch((error) => void console.log(JSON.stringify({ msg: "job limit card not posted", job: r.job, error: String(error) }))));
    // Nobody was asked, so the next run that gets here asks.
    if (!posted) return void (await this.move(r, ["limit"], "state = 'working'"));
    await this.move(r, ["limit"], "limit_run_id = $4, limit_message_id = $5", [posted.runId, posted.messageId]);
    await this.d.tell(r.bot_id, r.job, Math.max(1, Math.round(used))).catch(() => undefined);
  }
  private async closeCard(r: Row, answer: string): Promise<void> {
    if (r.limit_run_id && r.limit_message_id) await this.d.closeAsk({ runId: r.limit_run_id, messageId: r.limit_message_id, answer });
  }

  /** The ask-answer hook: true when the answer was for this card. */
  async answer(input: { spaceId: string; runId: string; messageId: string; answeredByUserId: string; answer: string }): Promise<boolean> {
    await this.ready();
    const [r] = (await this.d.query(`SELECT * FROM sticks_room_jobs WHERE limit_run_id = $1 AND limit_message_id = $2`, [input.runId, input.messageId])) as Row[];
    if (!r) return false;
    const stick = await this.chief(r);
    if (!stick || stick.spaceId !== input.spaceId || r.state !== "limit") return true;
    const answer = input.answer.trim();
    const go = answer === GO_ON.id || saysGoOn(answer);
    if (input.answeredByUserId !== r.user_id && !(await this.d.isAdmin(r.bot_id, input.answeredByUserId))) {
      await this.d.postNote(stick, "Only the business's owner or an admin can answer that.");
      return true;
    }
    if (!go) {
      if (!(await this.move(r, ["limit"], "state = 'stopped'"))) return true;
      await this.closeCard(r, STOP_FOR_NOW.label);
      await this.d.postNote(stick, STOPPED_NOTE);
      return true;
    }
    const at = { org: r.org_id, job: r.job };
    if (!(await this.move(r, ["limit"], "state = 'working', credits = ceil($4::float8)::int + add_credits", [Math.max(await this.used(at), r.credits)]))) return true;
    try {
      await this.start(stick, at, wentOn(r.add_credits, (await this.d.brief(r.task_id)) ?? r.title));
    } catch (error) {
      // Nothing starts during an update or while the AI is down: the card stays open, so they can press it again.
      await this.move(r, ["working"], "state = 'limit', credits = $4", [r.credits]);
      throw error;
    }
    await this.closeCard(r, GO_ON.label);
    await this.d.tell(r.bot_id, r.job, 0).catch(() => undefined);
    return true;
  }
}
