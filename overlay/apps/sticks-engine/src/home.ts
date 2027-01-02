// What a person's home on the website shows from their Sticks (Ray 2026-12-22, agent queue item 480): the questions that
// wait for them, the credits used per day, and the open tasks. One read, GET /internal/home, so the website never reads
// whole chats. The page where they answer is waiting.ts. Built by Claude Duet, 2026-12-22.
//
// Who sees what: a question only the person its run belongs to, whoever else is in the business. The credits of the
// whole business only its owner and admins; anyone else sees their own. The platform's owner, signed in to the platform's
// own business, also gets the credits of every business and what Claude models cost since a day they name: numbers only,
// never which business, Stick or chat.
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { contentEncryptionOf } from "../../../packages/db/src/encryption/content-encryption.ts";
import type { SqlQuery } from "./plugin-draft-store.js";
import { QUESTION_SCAN } from "./unanswerable-waits.js";
import { genderIn } from "./stick-names.js";
import { notCharged, unchargedMicros } from "./uncharged-calls.js";

/** 10,000 micro-dollars make one credit (docs/pulsar-engine-interface.md, section 5). */
export const MICROS_PER_CREDIT = 10_000;
const MAX_WAITS = 100;
const MAX_QUESTION = 200;
export const HOME_DAYS = 30;

export type Block = Record<string, unknown>;
export const words = (v: unknown) => (typeof v === "string" ? v.trim() : "");
export const isMap = (v: unknown): v is Block => !!v && typeof v === "object" && !Array.isArray(v);

/** The first paragraph of a question, short enough for a card. Pure; tested. */
export function shortQuestion(text: string): string {
  const first = text.trim().split(/\n\s*\n/)[0]!.replace(/\s+/g, " ").trim();
  if (first.length <= MAX_QUESTION) return first;
  const cut = first.slice(0, MAX_QUESTION - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > MAX_QUESTION / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

export type OpenQuestion = { question: string; site: string | null; answer_by: string | null };

/**
 * The open question in a message's blocks, as the app draws its card (agent RemoteStickData `_confirmFrom`): an ask
 * that is not answered or dismissed. A picker (`choice`) is none: upstream takes no answer for one (home-db.test.ts). `site` is set when the Stick asks to open a
 * website, `answer_by` (a date) when a tender closes. Undefined with none. Pure; tested.
 */
export function openQuestion(blocks: unknown): OpenQuestion | undefined {
  return openBlock(blocks)?.open;
}

/** `openQuestion` with the block it was read from, for the page that answers it (waiting.ts). */
export function openBlock(blocks: unknown): { open: OpenQuestion; block: Block } | undefined {
  if (!Array.isArray(blocks)) return undefined;
  for (const b of blocks) {
    if (!isMap(b)) continue;
    if (b.kind !== "ask" || b.status === "answered" || b.dismissed === true || words(b.answer)) continue;
    const closes = isMap(b.tender) ? words(b.tender.closes) : "";
    return {
      open: {
        question: shortQuestion(words(b.text)),
        site: words(b.site) || null,
        answer_by: /^\d{4}-\d{2}-\d{2}$/.test(closes) ? closes : null,
      },
      block: b,
    };
  }
  return undefined;
}

/**
 * The pronouns the website draws a Stick by: its description's, as in the app's team list, else its instructions'; null
 * when neither names one. The engine's own blocks don't count: a hirer's names both, for the Sticks it hires.
 */
export function pronounsOf(description: string, instructions = ""): "he" | "she" | null {
  const gender = genderIn(description) ?? genderIn(instructions.replace(/<!-- (sticks-[a-z-]+):start -->[\s\S]*?<!-- \1:end -->/g, ""));
  return gender ? (gender === "man" ? "he" : "she") : null;
}

export type Waiting = OpenQuestion & {
  stick: { id: string; name: string; role: string; color: string | null; pronouns: "he" | "she" | null };
  message: string;
  asked_at: string;
};

/** A question with where its answer goes; `team` is the team chat it was asked in. Only inside the engine. */
export type WaitingRow = { waiting: Waiting; space: string; run: string; thread: string; team: { id: string; name: string } | null; block: Block; blocks: unknown[] };

/** A copy in a chief of staff's chat of a question that waits for the same person in the same business (relayed-asks.ts). */
export const isCopyHere = (b: Block): boolean => b.relayed === true && b.displayOnly === true;
/** What waits for a person, each question once: without the copies of those that stand in the same list. */
export const eachOnce = (rows: WaitingRow[]): WaitingRow[] => rows.filter((r) => !isCopyHere(r.block));

/** Every question that waits for this person, the oldest first. One that cannot be read is left out. */
export async function waitingRows(prisma: PrismaClient, userId: string): Promise<WaitingRow[]> {
  const runs = await prisma.run.findMany({
    where: { userId, status: "waiting_input" },
    orderBy: { updatedAt: "asc" },
    take: MAX_WAITS,
    select: { id: true, spaceId: true, botId: true, threadId: true, thread: { select: { group: { select: { id: true, name: true, archivedAt: true } } } } },
  });
  if (!runs.length) return [];
  const bots = await prisma.bot.findMany({
    where: { id: { in: [...new Set(runs.map((r) => r.botId))] }, archivedAt: null },
    select: { id: true, name: true, description: true, instructions: true, color: true },
  });
  const byId = new Map(bots.map((b) => [b.id, b]));
  const out: WaitingRow[] = [];
  for (const run of runs) {
    const bot = byId.get(run.botId);
    const group = run.thread.group;
    if (!bot || group?.archivedAt) continue;
    await contentEncryptionOf(prisma)?.ring.all(run.spaceId);
    const messages = await prisma.message.findMany({
      where: { runId: run.id, role: "bot" },
      orderBy: { seq: "desc" },
      take: QUESTION_SCAN,
      select: { id: true, blocks: true, createdAt: true },
    });
    for (const m of messages) {
      const found = openBlock(m.blocks);
      if (!found) continue;
      const waiting: Waiting = {
        ...found.open,
        stick: {
          id: bot.id,
          name: bot.name,
          role: words(bot.description).split("\n")[0]!.trim(),
          color: words(bot.color) || null,
          pronouns: pronounsOf(bot.description ?? "", bot.instructions ?? ""),
        },
        message: m.id,
        asked_at: m.createdAt.toISOString(),
      };
      out.push({ waiting, space: run.spaceId, run: run.id, thread: run.threadId, team: group ? { id: group.id, name: group.name } : null, block: found.block, blocks: m.blocks as unknown[] });
      break;
    }
  }
  return out.sort((a, b) => a.waiting.asked_at.localeCompare(b.waiting.asked_at));
}

/** A time zone name the database and Intl both know, else UTC. */
export function zoneOr(name: string | undefined): string {
  if (!name || !/^[A-Za-z0-9_+\-/]{1,64}$/.test(name)) return "UTC";
  try {
    new Intl.DateTimeFormat("en", { timeZone: name });
    return name;
  } catch {
    return "UTC";
  }
}

const dayIn = (zone: string, at: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);

export type CreditDays = { total: number; days: Array<{ date: string; credits: number }> };

/** One row per day for the last `count` days ending today, the days without a run at 0. Pure; tested. */
export function fillDays(rows: ReadonlyArray<{ day: string; used: number | string }>, zone: string, now: Date, count = HOME_DAYS): CreditDays {
  const used = new Map(rows.map((r) => [r.day, Number(r.used)]));
  const [y, m, d] = dayIn(zone, now).split("-").map(Number) as [number, number, number];
  const days = Array.from({ length: count }, (_, i) => {
    const date = new Date(Date.UTC(y, m - 1, d - (count - 1 - i))).toISOString().slice(0, 10);
    return { date, credits: Math.round((used.get(date) ?? 0) / MICROS_PER_CREDIT) };
  });
  const micros = days.reduce((sum, x) => sum + (used.get(x.date) ?? 0), 0);
  return { total: Math.round(micros / MICROS_PER_CREDIT), days };
}

/** Whose runs count: one person's, one organization's, or every business's (the platform's own view). */
export type Scope = { userId: string } | { org: string } | { everyone: true };

export async function creditDays(query: SqlQuery, scope: Scope, zone: string, now = new Date()): Promise<CreditDays> {
  const [where, value] = "userId" in scope ? [`ru."userId" = $3`, scope.userId] : "org" in scope ? [`s."organizationId" = $3`, scope.org] : [`$3::text IS NULL`, null];
  const rows = (await query(
    `SELECT to_char(c.created_at AT TIME ZONE $1, 'YYYY-MM-DD') AS day, SUM(c.used_micros) AS used
       FROM sticks_credit_runs c JOIN runs ru ON ru.id = c.run_id JOIN spaces s ON s.id = ru."spaceId"
      WHERE c.created_at >= $2 AND ${where} GROUP BY 1`,
    [zone, new Date(now.getTime() - (HOME_DAYS + 1) * 86_400_000), value],
  )) as Array<{ day: string; used: number | string }>;
  return fillDays(rows, zone, now);
}

/** What Claude models cost since `since`, in micro-dollars, over every business: its runs, and the work no credit is taken for. */
export async function claudeSpentMicros(query: SqlQuery, since: Date): Promise<number> {
  const rows = (await query(
    `SELECT COALESCE(SUM(c.used_micros), 0) AS used FROM sticks_credit_runs c JOIN runs ru ON ru.id = c.run_id
      WHERE c.created_at >= $1 AND ru."modelId" ILIKE '%claude%'`,
    [since],
  )) as Array<{ used: number | string }>;
  return Number(rows[0]?.used ?? 0) + (await unchargedMicros(query, since, "claude"));
}

/** Open tickets in these spaces, and how many a Stick is busy with. */
export async function openTasks(prisma: PrismaClient, spaceIds: string[]): Promise<{ open: number; doing: number }> {
  if (!spaceIds.length) return { open: 0, doing: 0 };
  const rows = await prisma.ticket.groupBy({
    by: ["status"],
    where: { spaceId: { in: spaceIds }, status: { in: ["todo", "doing", "review", "blocked"] } },
    _count: { _all: true },
  });
  const count = (status: string) => rows.find((r) => r.status === status)?._count._all ?? 0;
  return { open: rows.reduce((sum, r) => sum + r._count._all, 0), doing: count("doing") };
}

/** `platform`: this is the platform's own owner (tenants.ts ownsPlatform). */
export type HomePerson = { userId: string; org: string; role: string | null; platform: boolean };
export type HomeDeps = { prisma: PrismaClient; query: SqlQuery; metered: boolean; asSystem: <T>(fn: () => Promise<T>) => Promise<T> };

const holds = (role: string | null, name: string) => String(role ?? "").split(",").map((r) => r.trim()).includes(name);

/** The whole answer. `credits` is null where runs are not metered; `platform` is there only for the platform's owner. */
export async function homeView(deps: HomeDeps, who: HomePerson, ask: { zone?: string; since?: string } = {}, now = new Date()) {
  const { prisma, query, asSystem } = deps;
  const zone = zoneOr(ask.zone);
  const runsIt = holds(who.role, "owner") || holds(who.role, "admin");
  const everyone = who.platform && holds(who.role, "owner");
  const since = ask.since ? new Date(ask.since) : undefined;
  const spaces = (await query(
    `SELECT s.id FROM spaces s WHERE s."organizationId" = $1
        AND EXISTS (SELECT 1 FROM space_members m WHERE m."spaceId" = s.id AND m."userId" = $2)`,
    [who.org, who.userId],
  )) as Array<{ id: string }>;
  const [waiting, credits, tasks, all, spent, onUs] = await Promise.all([
    asSystem(async () => eachOnce(await waitingRows(prisma, who.userId))),
    deps.metered ? creditDays(query, runsIt ? { org: who.org } : { userId: who.userId }, zone, now) : null,
    asSystem(() => openTasks(prisma, spaces.map((s) => s.id))),
    everyone && deps.metered ? creditDays(query, { everyone: true }, zone, now) : null,
    everyone && deps.metered && since && !Number.isNaN(since.getTime()) ? claudeSpentMicros(query, since) : null,
    everyone && deps.metered ? notCharged(query, new Date(now.getTime() - HOME_DAYS * 86_400_000)) : null,
  ]);
  return {
    waiting: { count: waiting.length, first: waiting[0]?.waiting ?? null },
    credits,
    tasks,
    ...(everyone ? { platform: { credits: all, claude_spent_usd: spent === null ? null : Math.round(spent / 10_000) / 100, not_charged: onUs } } : {}),
  };
}
