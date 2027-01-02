// Every time a Stick puts itself right (Ray 2026-12-26: "Can't we know each time it correct itself? This could let us see
// where it is failing"). One record for all of it, in sticks_harness_events (harness.ts), so nothing is counted twice:
//
//   draft_check     a reply was sent back before the person had it (plain-answer.ts)
//   number_guard    a figure was found after the reply went out (number-guard.ts), and the Stick looked again
//   own_correction  the Stick changed its answer after it was sent, without a check asking for it (detail.asked: a person
//                   had pointed out the mistake)
//
// Each holds which kind of fault it was (FAULTS, one short list), whether the second try came out right and what it cost.
// Never the words, and never a figure: a customer's chat is theirs. Only in the platform owner's own chats, in businesses
// of their own, the first and the corrected words are kept as well (sticks_correction_words, encrypted), for 30 days.
//
// Which model wrote the answer isn't kept again: it stands in the usage records of the run (detail.answer_run when that
// was an earlier one than the run that changed it), and the report reads it there, as a share of each model's answers (Ray
// 2026-12-27: "it might be model but we don't know").
//
// Read by GET /internal/corrections (engine secret), which Pulsar puts on the hub's Errors board, and by the senior chief
// of staff's brief on Monday, which gets one line when one kind stands out (weekly-briefing.ts).
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { askedToCorrect } from "./correction-limit.js";
import { type HarnessEvent, HARNESS_EVENTS_TABLE_SQL } from "./harness.js";
import { CHIEF_OF_STAFF_SPAWN_KEY } from "./onboarding-sessions.js";
import { LEAD_SPAWN_KEY } from "./hub-lead-stick.js";
import { SENIOR_CHIEF_SPAWN_KEY } from "./hub-team.js";
import { blocksText } from "./keep-going-wiring.js";
import { isPlatformOwner } from "./new-business-chief.js";
import { NUMBER_GUARD_MARKER } from "./number-guard.js";
import type { Fault, Mended } from "./plain-answer.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { MICROS_PER_CREDIT } from "./pulsar-credits.js";
import { ownerName } from "./record-access.js";
import { ROLE_PACKS } from "./role-packs.generated.js";
import { dropExample, rolesIn } from "./run-examples.js";
import { pulsarNameOf } from "./stick-access.js";
import { isPrivateStick } from "./private-stick-key.js";

export type Kind = Fault | "sent";
/** The short list, as a person reads it. */
export const FAULTS: Record<Kind, string> = {
  figure: "A figure with nothing behind it",
  tool: "The name of a tool shown",
  sum: "A sum shown as it was typed",
  setup: "Talk about its own rules or checks",
  sent: "An answer changed after it was sent",
};
export const CORRECTION_KINDS = ["draft_check", "number_guard", "own_correction"] as const;
export const WORDS_DAYS = 30;
export const CORRECTIONS_PATH = "/internal/corrections";
const MAX_WORDS = 4000;
const WORDS_LISTED = 50;
const DAY_MS = 86_400_000;
/** The first call's own cost may be booked just after the look at its reply, so the second try is counted from here. */
const BOOKED_MS = 500;

export const CORRECTION_WORDS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_correction_words (
  run TEXT NOT NULL,
  at TIMESTAMPTZ NOT NULL DEFAULT now(),
  stick TEXT NOT NULL,
  kinds TEXT NOT NULL,
  first_words TEXT NOT NULL,
  right_words TEXT NOT NULL,
  PRIMARY KEY (run, at)
)`;

/** Encrypts words with a key of their own (`use`), made from the engine's secret. */
export function wordsLock(secret: string, use = "sticks correction words", most = MAX_WORDS) {
  const key = Buffer.from(hkdfSync("sha256", secret, "", use, 32));
  return {
    lock(text: string): string {
      const iv = randomBytes(12);
      const c = createCipheriv("aes-256-gcm", key, iv);
      const body = Buffer.concat([c.update(text.slice(0, most), "utf8"), c.final()]);
      return Buffer.concat([iv, c.getAuthTag(), body]).toString("base64");
    },
    /** Undefined when they were locked with an earlier secret. */
    open(locked: string): string | undefined {
      try {
        const b = Buffer.from(locked, "base64");
        const d = createDecipheriv("aes-256-gcm", key, b.subarray(0, 12));
        d.setAuthTag(b.subarray(12, 28));
        return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8");
      } catch {
        return undefined;
      }
    },
  };
}

const CHIEFS = new Set<string | null>([CHIEF_OF_STAFF_SPAWN_KEY, LEAD_SPAWN_KEY, SENIOR_CHIEF_SPAWN_KEY]);
export const OTHER_ROLE = "Other";

/** The Stick's first role when it is one of ours; a role that a business named itself stays with that business. Pure; tested. */
export function roleFor(stick: { instructions: string | null; spawnKey: string | null } | undefined): string {
  const ours = rolesIn(stick?.instructions).find((r) => Object.hasOwn(ROLE_PACKS, r));
  return ours ?? (stick && CHIEFS.has(stick.spawnKey) ? "Chief of staff" : OTHER_ROLE);
}

type Finished = { runId: string; botId: string; threadId: string; spaceId: string; outcome: string };
type Asked = { userId: string; startedAt: Date | null; createdAt: Date; task: { prompt: string } | null };

export type CorrectionsDeps = {
  query: SqlQuery;
  prisma: PrismaClient;
  record: (e: HarnessEvent) => Promise<unknown>;
  asSystem: <T>(fn: () => Promise<T>) => Promise<T>;
  secret?: string | undefined;
  /** Whether this Pulsar user is the platform's owner. */
  isOwner?: (user: string) => boolean;
};

export async function ensureCorrections(query: SqlQuery): Promise<void> {
  await query(HARNESS_EVENTS_TABLE_SQL);
  await query(CORRECTION_WORDS_TABLE_SQL);
}

export async function dropOldWords(query: SqlQuery, now: Date = new Date()): Promise<void> {
  await query(`DELETE FROM sticks_correction_words WHERE at < $1`, [new Date(now.getTime() - WORDS_DAYS * DAY_MS)]);
}

/** Whose words may be kept: none of a private chat's (private-stick.ts). */
const orgOf = (stick: { spawnKey: string | null; org: string } | undefined) => (isPrivateStick(stick?.spawnKey) ? undefined : stick?.org);

export class Corrections {
  constructor(private d: CorrectionsDeps) {}

  private async stick(id: string) {
    const [s] = (await this.d.query(
      `SELECT b.instructions, b."spawnKey", s."organizationId" AS org FROM bots b JOIN spaces s ON s.id = b."spaceId" WHERE b.id = $1`,
      [id],
    )) as Array<{ instructions: string | null; spawnKey: string | null; org: string }>;
    return s;
  }

  /** What a run cost from a moment on, in micro-dollars. */
  private async cost(run: string, from: Date): Promise<number> {
    const [r] = (await this.d.query(
      `SELECT coalesce(sum("costUsd"), 0) AS usd FROM usage_records WHERE "runId" = $1 AND "createdAt" > $2::timestamp(3)`,
      [run, from.toISOString()],
    )) as Array<{ usd: number | string }>;
    return Math.ceil(Number(r?.usd ?? 0) * 1_000_000);
  }

  private async keep(e: Finished, userId: string, org: string | undefined, kinds: Kind[], first: string, right: string): Promise<void> {
    const { secret, query, isOwner = isPlatformOwner } = this.d;
    if (!secret || !org || !first || !isOwner(pulsarNameOf(userId)) || !(await ownerName(query, org, userId))) return;
    const { lock } = wordsLock(secret);
    await query(
      `INSERT INTO sticks_correction_words (run, stick, kinds, first_words, right_words) VALUES ($1, $2, $3, $4, $5)`,
      [e.runId, e.botId, kinds.join(","), lock(first), lock(right)],
    );
    await dropOldWords(query);
  }

  private asked(runId: string): Promise<Asked | null> {
    return this.d.asSystem(() =>
      this.d.prisma.run.findUnique({ where: { id: runId }, select: { userId: true, startedAt: true, createdAt: true, task: { select: { prompt: true } } } }),
    );
  }

  /** A reply that was sent back before the person had it, once its run is over. */
  async mended(e: Finished, m: Mended): Promise<void> {
    const [run, stick] = [await this.asked(e.runId), await this.stick(e.botId)];
    await this.d.record({
      kind: "draft_check", stick: e.botId, thread: e.threadId, run: e.runId, role: roleFor(stick), reason: m.kinds.join(","),
      detail: { kinds: m.kinds, right: m.right, cost_micros: await this.cost(e.runId, new Date(m.at.getTime() + BOOKED_MS)) },
    });
    if (run && m.second) await this.keep(e, run.userId, orgOf(stick), m.kinds, m.first, m.second);
  }

  /** For runFinishedHooks: what the look after a reply came to, and an answer the Stick changed without being asked to. */
  finished = async (e: Finished): Promise<void> => {
    const run = await this.asked(e.runId);
    if (!run) return;
    const from = run.startedAt ?? run.createdAt;
    const check = (run.task?.prompt ?? "").startsWith(NUMBER_GUARD_MARKER);
    const edits = (await this.d.query(
      `SELECT message_id FROM sticks_message_edits WHERE thread_id = $1 AND bot_id = $2 AND edited_at >= $3 ORDER BY edited_at DESC LIMIT 1`,
      [e.threadId, e.botId, from],
    )) as Array<{ message_id: string }>;
    const read = (where: { id: string } | { runId: string; role: "bot" }) =>
      this.d.asSystem(() => this.d.prisma.message.findFirst({ where, orderBy: { seq: "desc" }, select: { blocks: true, runId: true } }));
    const changed = edits[0] ? await read({ id: edits[0].message_id }) : undefined;
    const edited = changed?.blocks;
    const said = edited ? "" : blocksText((await read({ runId: e.runId, role: "bot" }))?.blocks);
    // The look after a reply ends without a message when nothing was wrong, so whatever it says is the right figure.
    const again = check ? said.trim() !== "" : /^\W*Corrected:/i.test(said);
    if (!check && !edited && !again) return;
    const stick = await this.stick(e.botId);
    const kinds: Kind[] = [check ? "figure" : "sent"];
    if (check) {
      // The figure check wrote its event when it sent the Stick back; this is how it ended.
      await this.d.query(
        `UPDATE sticks_harness_events SET role = $3, detail = detail || $4::jsonb
          WHERE id = (SELECT id FROM sticks_harness_events WHERE kind = 'number_guard' AND thread = $1 AND stick = $2 AND NOT detail ? 'right' ORDER BY id DESC LIMIT 1)`,
        [e.threadId, e.botId, roleFor(stick), JSON.stringify({
          right: e.outcome === "completed", fault: Boolean(edited) || again, cost_micros: await this.cost(e.runId, new Date(0)),
        })],
      );
    } else {
      await this.d.record({
        kind: "own_correction", stick: e.botId, thread: e.threadId, run: e.runId, role: roleFor(stick), reason: "sent",
        detail: {
          kinds, right: true, asked: await askedToCorrect(this.d, e.runId),
          ...(edits[0] ? { message: edits[0].message_id } : {}), ...(changed?.runId ? { answer_run: changed.runId } : {}),
        },
      });
    }
    // An answer that had to be changed is no example to learn from.
    if (changed?.runId) await dropExample(this.d.query, changed.runId).catch(() => {});
    const block = Array.isArray(edited) ? (edited as Array<{ originalText?: unknown }>).find((b) => typeof b?.originalText === "string") : undefined;
    if (block) await this.keep(e, run.userId, orgOf(stick), kinds, String(block.originalText), blocksText(edited).replace(/\n\n_Edited: [^\n]*_$/, ""));
  };
}

// ---- what is read --------------------------------------------------------------------------------------

export type CorrectionRow = { kind: string; role: string; at: Date | string; model?: string | null; detail: { kinds?: unknown; right?: unknown; fault?: unknown; cost_micros?: unknown } | null };
export type Count = { count: number; right: number; before: number };
/** A model with the answers it wrote, how many of them were put right, and that as a share of its answers, in percent. */
export type ModelCount = { model: string; answers: number; count: number; share: number };
export type CorrectionsReport = {
  days: number;
  /** Replies that people had from Sticks in these days, so that a count can be read against them. */
  answers: number;
  /** Corrections. One can hold two kinds of fault. */
  total: number;
  /** Put right before the person had the answer. */
  before: number;
  /** Came out right at the second try. */
  right: number;
  /** Looks after a reply that found nothing wrong. */
  needless: number;
  credits: number;
  kinds: Array<Count & { kind: Kind; name: string; previous: number; roles: Array<{ role: string; count: number }>; models: Array<{ model: string; count: number }> }>;
  roles: Array<{ role: string; count: number }>;
  /** The highest share first. Answers whose model nobody can tell are left out. */
  models: ModelCount[];
};

const mostFirst = (m: Map<string, number>) => [...m].map(([role, count]) => ({ role, count })).sort((a, b) => b.count - a.count || a.role.localeCompare(b.role));

/** "openai/gpt-oss-120b" and "gpt-oss-120b" are one model, whichever door it came through. */
const modelName = (id: string | null | undefined) => (id ?? "").trim().replace(/^.*\//, "");
const modelsFirst = (m: Map<string, number>) => mostFirst(m).map(({ role: model, count }) => ({ model, count }));

/** Counts the corrections of the last `days`, with the days before them as `previous`. Pure; tested. */
export function countCorrections(rows: CorrectionRow[], answers: number, days: number, now: Date, byModel: Array<{ model: string | null; n: number }> = []): CorrectionsReport {
  const since = now.getTime() - days * DAY_MS;
  const kinds = new Map<Kind, Count & { previous: number; roles: Map<string, number>; models: Map<string, number> }>();
  const roles = new Map<string, number>();
  const models = new Map<string, number>();
  const out = { total: 0, before: 0, right: 0, needless: 0 };
  let micros = 0;
  for (const r of rows) {
    const d = r.detail ?? {};
    const recent = new Date(r.at).getTime() >= since;
    if (recent) micros += Number(d.cost_micros) || 0;
    if (r.kind === "number_guard" && d.fault === false) {
      if (recent) out.needless++;
      continue;
    }
    const of = (Array.isArray(d.kinds) ? d.kinds : r.kind === "number_guard" ? ["figure"] : []).filter((k): k is Kind => Object.hasOwn(FAULTS, String(k)));
    if (!of.length) continue;
    const role = r.role || OTHER_ROLE;
    const model = modelName(r.model);
    const [before, right] = [r.kind === "draft_check", d.right === true];
    if (recent) {
      out.total++;
      if (before) out.before++;
      if (right) out.right++;
      roles.set(role, (roles.get(role) ?? 0) + 1);
      if (model) models.set(model, (models.get(model) ?? 0) + 1);
    }
    for (const k of of) {
      const c = kinds.get(k) ?? { count: 0, right: 0, before: 0, previous: 0, roles: new Map<string, number>(), models: new Map<string, number>() };
      kinds.set(k, c);
      if (!recent) {
        c.previous++;
        continue;
      }
      c.count++;
      if (before) c.before++;
      if (right) c.right++;
      c.roles.set(role, (c.roles.get(role) ?? 0) + 1);
      if (model) c.models.set(model, (c.models.get(model) ?? 0) + 1);
    }
  }
  const wrote = new Map<string, number>();
  for (const m of byModel) if (modelName(m.model)) wrote.set(modelName(m.model), (wrote.get(modelName(m.model)) ?? 0) + m.n);
  return {
    days, answers, ...out, credits: Math.ceil(micros / MICROS_PER_CREDIT),
    kinds: [...kinds].filter(([, c]) => c.count > 0).map(([kind, c]) => ({ kind, name: FAULTS[kind], ...c, roles: mostFirst(c.roles), models: modelsFirst(c.models) }))
      .sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind)),
    roles: mostFirst(roles),
    models: [...new Set([...wrote.keys(), ...models.keys()])]
      .map((model) => {
        const count = models.get(model) ?? 0;
        // An answer from just before these days can be put right in them.
        const all = Math.max(wrote.get(model) ?? 0, count);
        return { model, answers: all, count, share: Math.round((1000 * count) / all) / 10 };
      })
      .sort((a, b) => b.share - a.share || b.answers - a.answers || a.model.localeCompare(b.model)),
  };
}

/** The model that wrote a run's answer: the one of its last call. A backup model that stepped in is the one that counts. */
const modelOfRun = (since: string) => `SELECT DISTINCT ON ("runId") "runId", model FROM usage_records WHERE "runId" IS NOT NULL AND "operationKind" = 'answer' AND "createdAt" >= ${since}::timestamp(3)`;

export async function correctionsReport(query: SqlQuery, days: number, now: Date = new Date()): Promise<CorrectionsReport> {
  const from = (n: number) => new Date(now.getTime() - n * DAY_MS);
  const rows = (await query(
    `WITH e AS (SELECT kind, role, at, detail, COALESCE(detail->>'answer_run', run) AS wrote FROM sticks_harness_events WHERE kind = ANY($1::text[]) AND at >= $2),
          u AS (${modelOfRun("$3")} AND "runId" IN (SELECT wrote FROM e) ORDER BY "runId", "createdAt" DESC)
     SELECT e.kind, e.role, e.at, e.detail, COALESCE(u.model, r."modelId") AS model FROM e LEFT JOIN u ON u."runId" = e.wrote LEFT JOIN runs r ON r.id = e.wrote`,
    // The answer may be a day or two older than its correction.
    [[...CORRECTION_KINDS], from(2 * days), from(2 * days + 2).toISOString()],
  )) as CorrectionRow[];
  const byModel = (await query(
    `WITH u AS (${modelOfRun("$1")} ORDER BY "runId", "createdAt" DESC)
     SELECT COALESCE(u.model, r."modelId") AS model, count(*)::int AS n FROM runs r LEFT JOIN u ON u."runId" = r.id
      WHERE r.status = 'completed' AND r.trigger IN ('user', 'follow_up', 'routine', 'messaging') AND r."createdAt" >= $1::timestamp(3) GROUP BY 1`,
    [from(days).toISOString()],
  )) as Array<{ model: string | null; n: number }>;
  return countCorrections(rows, byModel.reduce((n, m) => n + m.n, 0), days, now, byModel);
}

export type CorrectionWords = { at: string; stick: string; kinds: string[]; first: string; right: string };

/** The kept words of the platform owner's own chats, newest first. */
export async function correctionWords(query: SqlQuery, secret: string, now: Date = new Date()): Promise<CorrectionWords[]> {
  await dropOldWords(query, now);
  const { open } = wordsLock(secret);
  const rows = (await query(
    `SELECT w.at, b.name AS stick, w.kinds, w.first_words, w.right_words FROM sticks_correction_words w LEFT JOIN bots b ON b.id = w.stick ORDER BY w.at DESC LIMIT ${WORDS_LISTED}`,
  )) as Array<{ at: Date | string; stick: string | null; kinds: string; first_words: string; right_words: string }>;
  return rows.flatMap((r) => {
    const [first, right] = [open(r.first_words), open(r.right_words)];
    return first === undefined || right === undefined
      ? []
      : [{ at: new Date(r.at).toISOString(), stick: r.stick ?? "", kinds: r.kinds.split(",").map((k) => FAULTS[k as Kind] ?? k), first, right }];
  });
}

/** One kind stands out when it happened at least this often, and is half of all or twice what it was the week before. */
export const STANDS_OUT = 5;

/** A model with fewer answers than this says nothing yet. */
const ENOUGH_ANSWERS = 20;

/** "gpt-oss-120b 6% of its 200 answers", the highest share first, three at most. Empty when there is nothing to compare. */
function modelShares(r: CorrectionsReport): string {
  const known = r.models.filter((m) => m.answers >= ENOUGH_ANSWERS).slice(0, 3);
  if (!known.some((m) => m.count)) return "";
  return ` By model: ${known.map((m) => `${m.model} ${m.share}% of its ${m.answers} answers`).join(", ")}.`;
}

/** One line for Monday's brief, or undefined when nothing stands out. Pure; tested. */
export function standsOutLine(r: CorrectionsReport): string | undefined {
  const k = r.kinds.find((x) => x.count >= STANDS_OUT && (x.count * 2 > r.total || x.count >= 2 * x.previous));
  if (!k) return undefined;
  const most = k.roles[0];
  return `Your Sticks put themselves right ${r.total} times this week. Most often: ${k.name.charAt(0).toLowerCase()}${k.name.slice(1)}, ${k.count} times` +
    `${most && most.role !== OTHER_ROLE && k.roles.length > 1 ? `, ${most.count} of them by the role ${most.role}` : ""} (the week before: ${k.previous}).${modelShares(r)} The numbers are under Errors.`;
}
