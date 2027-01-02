// A Stick asks before it works on a business's code (Ray 2026-12-26: "This could be useful in sticks. When it wants to
// work on a repo", then "Renders fine"). Before, it attached a repository to itself and asked again for every file.
//
// - github_start_code_job (patch 0126) posts one card: what it wants to do, in which repository, whether it may only
//   look or draft a change, and how many credits it may use. Only the business's owner or an admin can press Start.
// - Without a started job every other GitHub tool but the list of repositories refuses (withinJob in github-app.ts).
//   That one Start covers the job's own branch, its files and its draft pull request. A merge asks each time, always.
// - The credits are what the Stick and its helpers use from the Start on (day-limit.ts spentSince), so what it does for
//   somebody else meanwhile counts too. At the limit its GitHub tools close and a card asks whether it should go on;
//   it gets a few more model calls to say where it got to, then its run is ended. The person may also pick no limit
//   (Ray 2026-12-26: "option for unlimited when not capping the job"); a Stick never proposes that. The business's own
//   credits and Stop still end it.
// - The person can stop it on the card. What is on the branch stays there.
import { randomUUID } from "node:crypto";

import { CODE_JOBS_TABLE_SQL } from "./code-jobs-tables.js";
import { GO_ON, saysGoOn, STOP_FOR_NOW } from "./day-limit.js";
import { GithubError, type JobPass } from "./github-app.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { ensureTable } from "./pulsar-link.js";
import type { Lead, PostedAsk } from "./tender-asks.js";

export const CODE_JOB_TASK = "A code job waits for a person's Start (posted without a model turn)";
export const CODE_LIMIT_TASK = "A code job used its credits and asks whether to go on (posted without a model turn)";
export const START = { id: "start", label: "Start" } as const;
export const NOT_NOW = { id: "not_now", label: "Not now" } as const;
/** What the card offers to stop at. */
export const CREDIT_CHOICES: readonly number[] = [100, 200, 500];
/** The person's choice not to cap the job, as `credits`. */
const NO_LIMIT = 0;
const DEFAULT_CREDITS = 200;
const CREDITS_PER_USD = 100;
/** Model calls a run gets after the limit, to say where it got to. */
const LAST_CALLS = 3;

export type State = "asked" | "working" | "limit" | "done" | "stopped" | "declined";
type Row = {
  id: string; bot_id: string; user_id: string; title: string; question: string; job: string; repo: string; change: "look" | "draft";
  credits: number; add_credits: number; state: State; run_id: string | null; message_id: string | null; limit_run_id: string | null; limit_message_id: string | null;
  branch: string | null; pr: number | null; pr_url: string | null; files: string[]; step_kind: string; step_text: string; result: string;
  used_credits: number | null; nudged: boolean; started_at: Date | string | null; merged_at: Date | string | null;
};
export type Repo = { full_name: string; description: string | null };
/** Somebody signed in to the app. `admin`: the owner or an admin of the Stick's business. */
export type Person = { userId: string; admin: boolean };

export type CodeJobDeps = {
  query: SqlQuery;
  /** The repositories this person may use with this Stick (their business's, and what they lend it); undefined when GitHub isn't connected. */
  repos: (stick: string, userId: string) => Promise<Repo[] | undefined>;
  isAdmin: (stick: string, userId: string) => Promise<boolean>;
  /** Dollars the Stick's model calls cost since a moment. */
  spent: (stick: string, since: Date) => Promise<number>;
  postAsk: (stick: Lead, text: string, detail: string, actions: Array<{ id: string; label: string }>, task: string) => Promise<PostedAsk | undefined>;
  postNote: (stick: Lead, text: string) => Promise<void>;
  closeAsk: (a: { runId: string; messageId: string; answer: string }) => Promise<void>;
  /** Takes a card nobody answered out of the chat. */
  withdrawAsk: (a: PostedAsk) => Promise<void>;
  startStick: (stick: Lead, prompt: string) => Promise<void>;
  /** Whether the Stick has another run at work or waiting for a person. */
  busy: (stick: string, besidesRun: string) => Promise<boolean>;
  /** The last words of a run in the chat. */
  lastWords: (runId: string) => Promise<string>;
};

const words = (v: unknown, max: number): string => {
  const t = typeof v === "string" ? v.trim() : "";
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
};
const oneLine = (v: unknown, max: number) => words(typeof v === "string" ? v.replace(/\s+/g, " ") : v, max);
const creditsOf = (v: unknown): number | undefined => CREDIT_CHOICES.find((n) => n === Number(v));
/** Whether a job used up what it was given. */
const spentUp = (r: Pick<Row, "credits">, used: number): boolean => r.credits !== NO_LIMIT && used >= r.credits;
const changeOf = (v: unknown): "look" | "draft" | undefined => (v === "look" || v === "draft" ? v : undefined);

/** The card's words where the app can't draw it. The app draws its own from `detail`, in its own language. Pure; tested. */
export function codeJobCard(r: Pick<Row, "id" | "title" | "question" | "job" | "repo" | "change" | "credits">): { text: string; detail: string; actions: Array<{ id: string; label: string }> } {
  const may = r.change === "look" ? "I only look, and change nothing." : "I make a draft of the change. Nothing goes live from this: I ask you again for that.";
  return {
    text: `${r.question}\n${r.job}\nWhere: ${r.repo}. ${may} I stop at ${r.credits} credits.`,
    detail: JSON.stringify({ code_job: { id: r.id, title: r.title, question: r.question, job: r.job, repo: r.repo, change: r.change, credits: r.credits } }),
    actions: [{ ...START }, { ...NOT_NOW }],
  };
}

/** What the Stick starts with after the Start. Pure; tested. */
export function startPrompt(r: Pick<Row, "job" | "repo" | "change" | "credits">): string {
  const how =
    r.change === "look"
      ? "You may only look: read what you need and change nothing in the repository. Then write what you found and what you would change."
      : "You may draft a change: make a branch with github_create_branch from the main branch's newest commit, write on it, and open a pull request with github_create_pull_request. It opens as a draft. Run nothing on your computer: read the tests with github_get_checks and mend what fails. Never merge it: that is asked of the person later, when they say it should go live.";
  return [
    `The person pressed Start on your code job in ${r.repo}. What to do, in the words they agreed to: ${r.job}`,
    how,
    "Say in one short sentence that you are on it, then work. Write each commit message as what you are doing in plain words, in the person's language, because the card shows it to them.",
    `${r.credits === NO_LIMIT ? "They set no limit on credits: use what the job needs and no more." : `You may use about ${r.credits} credits.`} When you are finished, call github_finish_code_job with what came of it in one or two plain sentences, and end your reply with one short sentence. Leave out branches, commits and file names, unless they ask.`,
  ].join(" ");
}

const NEARLY = "[Automated message from Sticks, not from the person] This code job has nearly used the credits the person gave it. Finish the step you are on, and hand in what is ready with github_finish_code_job.";
const LIMIT = "[Automated message from Sticks, not from the person] This code job has used the credits the person gave it, so its GitHub tools are closed. A card asks them whether you should go on. Reply now in one or two short sentences: what is finished and what is left. Then stop, and don't ask whether to go on.";
const NUDGE = "Your code job isn't handed in yet. Carry on with it from where you stopped. If it is finished, call github_finish_code_job now. If you can't go on without an answer from the person, end your reply with that one question.";
const wentOn = (n: number) => `The person said you may go on with your code job, for about ${n} credits more. Carry on from where you stopped, and call github_finish_code_job when it is finished.`;

class CodeJobLimit extends Error {
  /** Patch 0018: final, so no other model is tried and the message ends the run. */
  readonly sticksTerminal = true;
  constructor() {
    super("I've stopped, because this code job used the credits you gave it.");
  }
}

const refuse = (message: string, status: 400 | 403 | 404 = 403) => new GithubError(message, status);

export class CodeJobs {
  /** Runs that worked on a job: run id -> what is known of it. */
  private readonly runs = new Map<string, { job: string; note?: string | undefined; told: Set<string>; last: number }>();
  constructor(private readonly d: CodeJobDeps) {}

  private async rows(where: string, values: unknown[]): Promise<Row[]> {
    await ensureTable(this.d.query, CODE_JOBS_TABLE_SQL);
    return (await this.d.query(`SELECT * FROM sticks_code_jobs WHERE ${where} ORDER BY created_at DESC, id`, values)) as Row[];
  }
  /** Changes a job only while it stands in one of these states: undefined for whoever came second. */
  private async move(id: string, from: State[], set: string, values: unknown[] = []): Promise<Row | undefined> {
    const [row] = (await this.d.query(`UPDATE sticks_code_jobs SET ${set} WHERE id = $1 AND state = ANY($2::text[]) RETURNING *`, [id, from, ...values])) as Row[];
    return row;
  }
  private async lead(stick: string, userId: string): Promise<Lead | undefined> {
    const [bot] = (await this.d.query(`SELECT id, "spaceId" FROM bots WHERE id = $1 AND "archivedAt" IS NULL`, [stick])) as Array<{ id: string; spaceId: string }>;
    return bot ? { ...bot, userId } : undefined;
  }
  private async used(r: Row): Promise<number> {
    if (r.used_credits !== null) return Number(r.used_credits);
    return r.started_at ? (await this.d.spent(r.bot_id, new Date(r.started_at))) * CREDITS_PER_USD : 0;
  }

  // ---- the Stick's two tools ---------------------------------------------------------------------------------------

  /** github_start_code_job: shows the card. `userId`: who asked the Stick. */
  async ask(stickId: string, userId: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const title = oneLine(args.title, 80).replace(/[.?!]+$/, "");
    const question = oneLine(args.question, 120);
    const job = words(args.job, 600);
    const change = changeOf(args.change);
    if (!title || !question || !job || !change) throw refuse("title, question, job and change (look or draft) are required. No card was shown.", 400);
    const given = await this.d.repos(stickId, userId);
    if (!given) return { error: 'GitHub is not connected for this business. Call connect_app with "github". No card was shown.' };
    const wanted = `${oneLine(args.owner, 100)}/${oneLine(args.repo, 100)}`.toLowerCase();
    const repo = given.find((r) => r.full_name.toLowerCase() === wanted)?.full_name;
    if (!repo) return { error: `The business didn't give Sticks that repository. It gave: ${given.slice(0, 30).map((r) => r.full_name).join(", ") || "none"}. No card was shown.` };
    const [open] = await this.rows("bot_id = $1 AND state IN ('asked', 'working', 'limit')", [stickId]);
    if (open?.state === "working") return { error: `You are still at work on a code job in ${open.repo} ("${open.title}"). Hand that in first with github_finish_code_job. No card was shown.` };
    const stick = await this.lead(stickId, userId);
    if (!stick) throw refuse("The card could not be shown. Nothing was done.");
    // One question of this kind at a time: a newer one takes the place of the last.
    if (open) await this.takeBack(open);
    const credits = creditsOf(args.credits) ?? DEFAULT_CREDITS;
    const row = { id: randomUUID(), title, question, job, repo, change, credits };
    const card = codeJobCard(row);
    const posted = await this.d.postAsk(stick, card.text, card.detail, card.actions, CODE_JOB_TASK);
    if (!posted) throw refuse("The card could not be shown. Nothing was done.");
    await this.d.query(
      `INSERT INTO sticks_code_jobs (id, bot_id, user_id, title, question, job, repo, change, credits, add_credits, run_id, message_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9, $10, $11)`,
      [row.id, stickId, userId, title, question, job, repo, change, credits, posted.runId, posted.messageId],
    );
    return { card_shown: true, note: "The card asks the person and says it all. End your reply now with one short sentence and do nothing else on this: you start by yourself when they press Start." };
  }

  private async takeBack(r: Row): Promise<void> {
    const was = await this.move(r.id, ["asked", "limit"], `state = CASE state WHEN 'asked' THEN 'declined' ELSE 'stopped' END, used_credits = $3, ended_at = now()`, [await this.used(r)]);
    if (!was) return;
    if (r.state === "asked" && r.run_id && r.message_id) await this.d.withdrawAsk({ runId: r.run_id, messageId: r.message_id });
    if (r.state === "limit") await this.closeLimit(r, STOP_FOR_NOW.label);
  }

  /** github_finish_code_job: the job is handed in. */
  async finish(stickId: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const [r] = await this.rows("bot_id = $1 AND state = 'working'", [stickId]);
    if (!r) throw refuse("You have no code job at work. Nothing was done.", 404);
    const result = words(args.summary, 400);
    if (!result) throw refuse("summary is required. Nothing was done.", 400);
    if (r.files.length && !r.pr) throw refuse("Open the pull request first with github_create_pull_request, so the person can see the draft. Nothing was done.", 400);
    const done = await this.move(r.id, ["working"], "state = 'done', result = $3, used_credits = $4, ended_at = now()", [result, await this.used(r)]);
    if (!done) throw refuse("This code job was stopped. Nothing was done.");
    return {
      handed_in: true,
      note: r.pr
        ? "The card shows it, with the draft. End your reply with one short sentence: they tell you when it should go live, and you ask once more before it does. Do not merge it now."
        : "The card shows it. End your reply with what the person needs to know, in a few words.",
    };
  }

  // ---- every other GitHub tool ---------------------------------------------------------------------------------------

  /** What the Stick's job lets it do in this repository now. Undefined: nothing. */
  async pass(stickId: string, op: string, args: Record<string, unknown>, runId: string): Promise<JobPass | undefined> {
    if (op === "list_repos") return undefined;
    const all = await this.rows("bot_id = $1 AND state IN ('working', 'limit', 'done')", [stickId]);
    const wanted = `${String(args.owner ?? "").trim()}/${String(args.repo ?? "").trim()}`.toLowerCase();
    // After it is handed in, a job is only looked for by its own pull request.
    const open = all.find((r) => r.state !== "done");
    const own = all.find((r) => r.repo.toLowerCase() === wanted && r.pr && String(r.pr) === String(args.pull_number ?? ""));
    const follow = own ?? all.find((r) => r.repo.toLowerCase() === wanted && r.pr);
    const r = own?.state === "done" ? own : (open ?? follow);
    if (!r) return undefined;
    if (r.state === "working" && runId) {
      const seen = this.runs.get(runId);
      if (seen) seen.job = r.id;
      else this.runs.set(runId, { job: r.id, told: new Set(), last: LAST_CALLS });
    }
    const used = r.state === "working" ? await this.used(r) : 0;
    if (spentUp(r, used)) await this.atLimit(r, used);
    if (r.state === "limit" || spentUp(r, used)) {
      const seen = this.runs.get(runId);
      if (seen) seen.note = LIMIT;
      throw refuse("This code job used the credits the person gave it. The card asks them whether you should go on. Nothing was done.");
    }
    return { repo: r.repo, change: r.change, branch: r.branch, pr: r.pr, done: r.state === "done", user: r.user_id };
  }

  /** What a new run of this Stick may do on GitHub, for the tools it is offered (outsideJob in github-app.ts). */
  async now(stickId: string): Promise<"none" | "look" | "draft" | "after"> {
    const all = await this.rows("bot_id = $1 AND state IN ('working', 'limit', 'done')", [stickId]);
    const open = all.find((r) => r.state !== "done");
    if (open?.state === "working") return open.change;
    return all.some((r) => r.state === "done" && r.pr) ? "after" : "none";
  }

  /** Keeps what the call did: the job's branch, its files, its pull request, and what the card says it is doing. */
  async did(stickId: string, op: string, args: Record<string, unknown>, answer: unknown): Promise<void> {
    if (op === "list_repos") return;
    const a = (answer ?? {}) as Record<string, unknown>;
    if (op === "merge_pull_request") {
      if (a.merged === true) await this.d.query(`UPDATE sticks_code_jobs SET merged_at = now() WHERE bot_id = $1 AND lower(repo) = $2 AND pr = $3 AND merged_at IS NULL`, [stickId, `${String(args.owner).trim()}/${String(args.repo).trim()}`.toLowerCase(), Number(args.pull_number)]);
      return;
    }
    const [r] = await this.rows("bot_id = $1 AND state = 'working'", [stickId]);
    if (!r) return;
    if (op === "create_branch" && typeof a.ref === "string") await this.move(r.id, ["working"], "branch = $3", [a.ref.replace(/^refs\/heads\//, "")]);
    if (op === "create_pull_request" && typeof a.number === "number") await this.move(r.id, ["working"], "pr = $3, pr_url = $4", [a.number, typeof a.html_url === "string" ? a.html_url : null]);
    if (op === "write_file") {
      await this.move(r.id, ["working"], "files = CASE WHEN $3 = ANY(files) THEN files ELSE array_append(files, $3) END, step_kind = 'write', step_text = $4", [String(args.path ?? "").replace(/^(\.?\/)+/, ""), oneLine(String(args.message ?? "").split("\n")[0], 120)]);
    } else if (op === "add_starter_site") {
      await this.move(r.id, ["working"], "files = files || $3::text[], step_kind = 'write', step_text = $4", [a.files, oneLine(String(args.name ?? ""), 120)]);
    } else {
      const kind = op === "get_checks" ? "checks" : op === "create_pull_request" ? "draft" : op === "create_branch" ? undefined : "read";
      // What it wrote last says more than a file it opens in between.
      if (kind && !(kind === "read" && r.step_kind === "write")) await this.move(r.id, ["working"], "step_kind = $3, step_text = ''", [kind]);
    }
  }

  // ---- the credits ---------------------------------------------------------------------------------------------------

  /** Before each model call of a run (engine.ts puts it in front of the credits' own look). Throws to end the run. */
  async beforeCall(runId: string | undefined): Promise<void> {
    const seen = runId ? this.runs.get(runId) : undefined;
    if (!seen) return;
    const [r] = await this.rows("id = $1", [seen.job]);
    if (!r) return;
    if (r.state === "working") {
      const used = await this.used(r);
      if (!spentUp(r, used)) {
        if (r.credits !== NO_LIMIT && used >= r.credits * 0.8) seen.note = NEARLY;
        return;
      }
      await this.atLimit(r, used);
    } else if (r.state !== "limit") return;
    seen.note = LIMIT;
    if (seen.last-- <= 0) throw new CodeJobLimit();
  }

  /** Whether a run works on a job that a person started: the day limit is for what a Stick does by itself. */
  holds(runId: string): boolean {
    return this.runs.has(runId);
  }

  /** For sticksTurnSteers (patch 0071): each note once per run. */
  steer = ({ runId }: { runId: string }): string | undefined => {
    const seen = this.runs.get(runId);
    if (!seen?.note || seen.told.has(seen.note)) return undefined;
    seen.told.add(seen.note);
    return seen.note;
  };

  private async atLimit(r: Row, used: number): Promise<void> {
    const now = await this.move(r.id, ["working"], "state = 'limit', limit_run_id = NULL, limit_message_id = NULL");
    if (!now) return;
    const stick = await this.lead(r.bot_id, r.user_id);
    const posted =
      stick &&
      (await this.d
        .postAsk(stick, `I've used ${Math.round(used)} credits on this code job. Should I go on?`, `"${r.title}" isn't finished yet. If you say yes, I can use about ${r.add_credits} more.`, [{ ...GO_ON }, { ...STOP_FOR_NOW }], CODE_LIMIT_TASK)
        .catch(() => undefined));
    if (posted) await this.move(r.id, ["limit"], "limit_run_id = $3, limit_message_id = $4", [posted.runId, posted.messageId]);
  }
  private async closeLimit(r: Row, answer: string): Promise<void> {
    if (r.limit_run_id && r.limit_message_id) await this.d.closeAsk({ runId: r.limit_run_id, messageId: r.limit_message_id, answer });
  }

  // ---- what a person presses -----------------------------------------------------------------------------------------

  /** Start, with what the person changed on the card. */
  async start(id: string, by: Person, changed: { job?: unknown; repo?: unknown; change?: unknown; credits?: unknown } = {}): Promise<{ status: 200 | 400 | 403 | 404 | 409; body: Record<string, unknown> }> {
    const [r] = await this.rows("id = $1", [id]);
    if (!r) return { status: 404, body: { error: "This code job is not there any more." } };
    if (!by.admin) return { status: 403, body: { error: "Only the business's owner or an admin can start work on its code." } };
    if (r.state !== "asked") return { status: 409, body: { error: "This was answered already." } };
    const job = changed.job === undefined ? r.job : words(changed.job, 2000);
    const change = changed.change === undefined ? r.change : changeOf(changed.change);
    const credits = changed.credits === undefined ? r.credits : changed.credits === NO_LIMIT ? NO_LIMIT : creditsOf(changed.credits);
    if (!job || !change || credits === undefined) return { status: 400, body: { error: "Say what the Stick should do." } };
    const wanted = (typeof changed.repo === "string" ? changed.repo : r.repo).toLowerCase();
    const repo = (await this.d.repos(r.bot_id, by.userId))?.find((g) => g.full_name.toLowerCase() === wanted)?.full_name;
    if (!repo) return { status: 409, body: { error: "Sticks can't open that repository on GitHub any more. Pick another one." } };
    const stick = await this.lead(r.bot_id, by.userId);
    if (!stick) return { status: 404, body: { error: "This Stick is not there any more." } };
    // Who pressed Start is who it works for from here on.
    const started = await this.move(id, ["asked"], "state = 'working', user_id = $3, job = $4, repo = $5, change = $6, credits = $7, add_credits = $7, started_at = now()", [by.userId, job, repo, change, credits]);
    if (!started) return { status: 409, body: { error: "This was answered already." } };
    if (r.run_id && r.message_id) await this.d.closeAsk({ runId: r.run_id, messageId: r.message_id, answer: START.id });
    await this.d.startStick(stick, startPrompt(started));
    return { status: 200, body: await this.view(started, by) };
  }

  /** Stop. The caller ends the Stick's runs; what is on the branch stays. */
  async stop(id: string, by: Person): Promise<{ status: 200 | 404 | 409; body: Record<string, unknown>; stick?: string }> {
    const [r] = await this.rows("id = $1", [id]);
    if (!r) return { status: 404, body: { error: "This code job is not there any more." } };
    const stopped = await this.end(r);
    return stopped ? { status: 200, body: await this.view(stopped, by), stick: r.bot_id } : { status: 409, body: { error: "This code job isn't at work any more." } };
  }
  private async end(r: Row): Promise<Row | undefined> {
    const stopped = await this.move(r.id, ["working", "limit"], "state = 'stopped', used_credits = $3, ended_at = now()", [await this.used(r)]);
    if (stopped) await this.closeLimit(r, STOP_FOR_NOW.label);
    return stopped;
  }

  /** The ask-answer hook: true when the answer was for one of these two cards. */
  async answer(input: { spaceId: string; runId: string; messageId: string; answeredByUserId: string; answer: string }): Promise<boolean> {
    const [r] = await this.rows("(run_id = $1 AND message_id = $2) OR (limit_run_id = $1 AND limit_message_id = $2)", [input.runId, input.messageId]);
    if (!r) return false;
    const stick = await this.lead(r.bot_id, input.answeredByUserId);
    if (!stick || stick.spaceId !== input.spaceId) return true;
    const by = { userId: input.answeredByUserId, admin: await this.d.isAdmin(r.bot_id, input.answeredByUserId) };
    const answer = input.answer.trim();
    if (r.run_id === input.runId) {
      if (r.state !== "asked") return true;
      if (answer === NOT_NOW.id) {
        if (await this.move(r.id, ["asked"], "state = 'declined', ended_at = now()")) await this.d.closeAsk({ runId: input.runId, messageId: input.messageId, answer: NOT_NOW.id });
        return true;
      }
      if (answer !== START.id) {
        await this.d.postNote(stick, "To change what I'll do, tell me here in the chat. I start only when you press Start on the card.");
        return true;
      }
      const { status, body } = await this.start(r.id, by);
      if (status !== 200) await this.d.postNote(stick, String(body.error));
      return true;
    }
    if (r.state !== "limit") return true;
    const go = answer === GO_ON.id || saysGoOn(answer);
    if (go && !by.admin) {
      await this.d.postNote(stick, "Only the business's owner or an admin can give a code job more credits.");
      return true;
    }
    if (!go) {
      await this.end(r);
      return true;
    }
    const more = await this.move(r.id, ["limit"], "state = 'working', credits = ceil($3::float8)::int + add_credits, nudged = false", [Math.max(await this.used(r), r.credits)]);
    if (!more) return true;
    await this.closeLimit(r, GO_ON.label);
    await this.d.startStick(stick, wentOn(r.add_credits));
    return true;
  }

  // ---- when a run ends -------------------------------------------------------------------------------------------------

  /** For runFinishedHooks: a job whose run ended without handing it in gets one push; after that the card says it stopped. */
  finished = async (e: { runId: string; botId: string; outcome: string }): Promise<void> => {
    const worked = this.runs.delete(e.runId);
    const [r] = await this.rows("bot_id = $1 AND state = 'working'", [e.botId]);
    if (!r) return;
    if (worked && e.outcome === "cancelled") return void (await this.end(r));
    if (await this.d.busy(r.bot_id, e.runId)) return;
    // It asked the person something, so it is their turn.
    if (/[?？]["')\]]*$/.test((await this.d.lastWords(e.runId)).trim())) return void (await this.move(r.id, ["working"], "step_kind = 'waits', step_text = '', nudged = false"));
    const stick = await this.lead(r.bot_id, r.user_id);
    if (stick && !r.nudged && (await this.move(r.id, ["working"], "nudged = true"))) return this.d.startStick(stick, NUDGE);
    await this.end(r);
  };

  // ---- what the app draws ----------------------------------------------------------------------------------------------

  async get(id: string): Promise<Row | undefined> {
    return (await this.rows("id = $1", [id]))[0];
  }
  async view(r: Row, by: Person): Promise<Record<string, unknown>> {
    return {
      id: r.id, state: r.state, title: r.title, question: r.question, job: r.job, repo: r.repo, change: r.change, credits: r.credits, choices: [...CREDIT_CHOICES, NO_LIMIT],
      used: Math.round(await this.used(r)), step: { kind: r.step_kind, text: r.step_text }, files: r.files.length, result: r.result, draft_url: r.pr_url,
      merged: r.merged_at !== null, can_start: by.admin,
    };
  }
}
