// A pupil in a live lesson's chat asks for a person, or writes about danger (agent queue item 1045; Ray 2026-12-26: "Yes,
// email me"). The school's Pulsar is told, keeps it for the school's owner alone and emails them (agent
// replay/pulsar/lib/lesson_help.py).
//
// Two eyes look, because a child's message must not wait for one that sleeps:
// - plain code reads every message a pupil sends (lesson-help-words.ts), also when no AI answers;
// - the host itself calls tell_the_school (patch 0127) for what those words miss.
// Pulsar takes the same message twice for one.
//
// When Pulsar can't be reached, or its email doesn't go out, the school's chief of staff says so in the owner's chat, without
// who it is or what was written, and Pulsar is asked again every minute for a day. What waits is kept sealed.
import { randomUUID } from "node:crypto";

import type { BusinessChief } from "./business-chiefs.js";
import { helpIn, type HelpKind } from "./lesson-help-words.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { seal, unseal } from "./stick-pulsar-accounts.js";

export const LESSON_HELP_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_lesson_help (
  id text PRIMARY KEY,
  org_id text NOT NULL,
  sealed text NOT NULL,
  noted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
)`;
export const TRY_AGAIN_EVERY_MS = 60_000;
const GIVE_UP_HOURS = 24;
const SAID_LONG = 2_000;

export type LessonHelpDeps = {
  query: SqlQuery;
  /** The engine secret: what waits is sealed with it. */
  secret: () => string | undefined;
  /** One call to the Pulsar of an organization; throws, or answers without ok, when it didn't take it. */
  pulsar: (org: string, body: Record<string, unknown>) => Promise<Record<string, unknown>>;
  chiefs: () => Promise<BusinessChief[]>;
  postNote: (chief: BusinessChief, words: string) => Promise<void>;
  log: (msg: string, fields: Record<string, unknown>) => void;
};
type Body = { lesson_run_id: string; student: string; kind: HelpKind; said: string };

/** The space and the pupil's key in an engine user id (lesson-host.ts lessonStudentUserId). */
const PUPIL = /^lesson-([0-9a-f]{8}-[0-9a-f-]{27})-(.+)$/;

const about = (kind: HelpKind) => (kind === "danger" ? "A pupil in a live lesson wrote something that may mean they are not safe" : "A pupil in a live lesson asks for a person");
/** What the chief of staff says when the email can't. Never who it is, nor what they wrote: chats are remembered. */
export const chiefsNote = (kind: HelpKind, page: string | undefined) =>
  page
    ? `${about(kind)}, and the email about it couldn't be sent. You can read it here, once you sign in: ${page}`
    : `${about(kind)}. The server that keeps who it is can't be reached right now. I keep trying, and you get an email as soon as it can.`;

export class LessonHelp {
  /** What each pupil wrote last, for the host's own call, which doesn't carry it. Gone with the engine's restart. */
  private readonly last = new Map<string, string>();
  /** One pupil's news goes out in order. */
  private readonly busy = new Map<string, Promise<unknown>>();
  /** Whom the chief of staff spoke of already: one note for a pupil, a lesson and a kind, however much they write. */
  private readonly spokenOf = new Set<string>();

  constructor(private readonly deps: LessonHelpDeps) {}

  /** Every message a pupil sent (pulsar-front.ts). Never throws: their chat goes on. */
  async said(userId: string, text: string): Promise<void> {
    this.last.delete(userId);
    this.last.set(userId, text.slice(0, SAID_LONG));
    if (this.last.size > 5_000) this.last.delete(this.last.keys().next().value!);
    const kind = helpIn(text);
    if (kind) await this.tell(userId, kind).catch((error) => this.deps.log("telling the school about a pupil failed", { kind, error: String(error) }));
  }

  /** Tells the school. True when its owner hears of it: by email, or in their chief of staff's chat. */
  tell(userId: string, kind: HelpKind): Promise<boolean> {
    const mine = (this.busy.get(userId) ?? Promise.resolve()).catch(() => undefined).then(() => this.report(userId, kind));
    this.busy.set(userId, mine);
    const done = () => void (this.busy.get(userId) === mine && this.busy.delete(userId));
    mine.then(done, done);
    return mine;
  }

  private async report(userId: string, kind: HelpKind): Promise<boolean> {
    const [, hostSpaceId, student] = PUPIL.exec(userId) ?? [];
    if (!hostSpaceId || !student) return false;
    const [run] = (await this.deps.query(
      `SELECT r.run_id, s."organizationId" AS org FROM sticks_lesson_runs r JOIN spaces s ON s.id = r.space_id WHERE r.host_space_id = $1`, [hostSpaceId],
    )) as Array<{ run_id: string; org: string }>;
    const secret = this.deps.secret();
    if (!run || !secret) return false;
    const body: Body = { lesson_run_id: run.run_id, student, kind, said: this.last.get(userId) ?? "" };
    const id = randomUUID();
    await this.deps.query(LESSON_HELP_TABLE_SQL, []);
    await this.deps.query(`INSERT INTO sticks_lesson_help (id, org_id, sealed) VALUES ($1, $2, $3)`, [id, run.org, seal(JSON.stringify(body), secret)]);
    return this.deliver({ id, org: run.org, noted: false }, body);
  }

  /** One try. The row stays until Pulsar has it. */
  private async deliver(row: { id: string; org: string; noted: boolean }, body: Body): Promise<boolean> {
    let answer: Record<string, unknown> = {};
    try {
      answer = await this.deps.pulsar(row.org, body);
    } catch (error) {
      answer = { reason: String(error) };
    }
    if (answer.ok === true) await this.deps.query(`DELETE FROM sticks_lesson_help WHERE id = $1`, [row.id]);
    else if (!row.noted) this.deps.log("the school couldn't be told about a pupil yet", { kind: body.kind, reason: String(answer.reason) });
    if (answer.ok === true && answer.mailed === true) return true;
    const whom = [row.org, body.lesson_run_id, body.student, body.kind].join(" ");
    if (row.noted || this.spokenOf.has(whom)) return true; // the chief of staff said so already
    const chief = (await this.deps.chiefs()).find((c) => c.org === row.org);
    if (!chief) return false;
    await this.deps.postNote(chief, chiefsNote(body.kind, answer.ok === true && typeof answer.page === "string" ? answer.page : undefined));
    this.spokenOf.add(whom);
    await this.deps.query(`UPDATE sticks_lesson_help SET noted = true WHERE id = $1`, [row.id]);
    return true;
  }

  /** What Pulsar didn't take yet, oldest first. */
  async tryAgain(now: Date = new Date()): Promise<void> {
    await this.deps.query(LESSON_HELP_TABLE_SQL, []);
    await this.deps.query(`DELETE FROM sticks_lesson_help WHERE created_at < $1`, [new Date(now.getTime() - GIVE_UP_HOURS * 3_600_000)]);
    const secret = this.deps.secret();
    const rows = (await this.deps.query(
      `SELECT id, org_id AS org, sealed, noted FROM sticks_lesson_help WHERE created_at < $1 ORDER BY created_at LIMIT 50`, [new Date(now.getTime() - TRY_AGAIN_EVERY_MS / 2)],
    )) as Array<{ id: string; org: string; sealed: string; noted: boolean }>;
    for (const { sealed, ...row } of secret ? rows : []) {
      await this.deliver(row, JSON.parse(unseal(sealed, secret!)) as Body).catch((error) => this.deps.log("telling the school about a pupil failed", { error: String(error) }));
    }
  }
}

/** What the host reads after tell_the_school, so that it says to the pupil what is true. */
export const hostAnswer = (told: boolean) =>
  told
    ? {
        told: true,
        say: "The school's owner is told now and can read what the pupil wrote. Say so. Say too that you don't know when they read it or answer, so the pupil shouldn't wait for it.",
      }
    : { told: false, say: "The school could not be told. Say so honestly, and ask the pupil to go to an adult they trust themselves." };
