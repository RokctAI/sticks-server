// Approval limits (Ray 2026-12-11, proposal page item 3; screen waits for Ray's yes on the render). Successful
// companies write down who may spend or sign what. The owner sets once how much the Sticks may do without asking:
// inside a limit a Stick goes ahead and tells the owner in the next brief; above it the owner gets an Approve card.
// Tenders (tender-submit-lock.ts) and anything that deletes data always ask, whatever is set here.
import { randomBytes } from "node:crypto";
import type { SqlQuery } from "./plugin-draft-store.js";

/** Memory note every Stick in the space reads, so it knows what it may do alone. */
export const LIMITS_MEMORY_PATH = "approval-limits.md";

export const LIMITS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_approval_limits (
  space_id text PRIMARY KEY,
  limits jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
)`;

/** What a limit can cover. Money in rands; discount in percent. */
export const LIMIT_KINDS = {
  buy: { unit: "rand", label: "Buy for the business (each purchase or order)" },
  pay_bill: { unit: "rand", label: "Pay a supplier bill already approved in Pulsar" },
  discount: { unit: "percent", label: "Give a customer a discount" },
  refund: { unit: "rand", label: "Refund a customer" },
  quote: { unit: "rand", label: "Send a quote" },
  contract: { unit: "rand", label: "Sign a contract" },
  hire: { unit: "count", label: "Hire a new Stick" },
} as const;
export type LimitKind = keyof typeof LIMIT_KINDS;

/** Kind to its ceiling; 0 or missing means always ask. */
export type Limits = Partial<Record<LimitKind, number>>;

export class LimitsError extends Error {}

/** Keeps known kinds with a whole, non-negative amount; a percent stays at or under 100. Pure; tested. */
export function parseLimits(v: unknown): Limits {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new LimitsError("limits must be an object");
  const out: Limits = {};
  for (const [k, raw] of Object.entries(v as Record<string, unknown>)) {
    if (!(k in LIMIT_KINDS)) throw new LimitsError(`unknown limit: ${k}`);
    const n = typeof raw === "number" ? raw : Number(raw);
    if (!Number.isFinite(n) || n < 0 || Math.floor(n) !== n) throw new LimitsError(`${k} must be a whole number, 0 or more`);
    if (LIMIT_KINDS[k as LimitKind].unit === "percent" && n > 100) throw new LimitsError(`${k} is a percent, at most 100`);
    if (n > 0) out[k as LimitKind] = n;
  }
  return out;
}

/** Kinds that always ask the owner, whatever limit is set (refund-asks.ts: the hub also insists on the owner's approval). */
const ALWAYS_ASK: readonly LimitKind[] = ["refund"];

/** Whether an action of [kind] for [amount] may go ahead without asking. Pure; tested. */
export function withinLimit(limits: Limits, kind: LimitKind, amount: number): boolean {
  if (ALWAYS_ASK.includes(kind)) return false;
  const cap = limits[kind];
  return cap !== undefined && cap > 0 && Number.isFinite(amount) && amount >= 0 && amount <= cap;
}

export async function readLimits(query: SqlQuery, spaceId: string): Promise<Limits> {
  await query(LIMITS_TABLE_SQL, []);
  const rows = (await query(`SELECT limits FROM sticks_approval_limits WHERE space_id = $1`, [spaceId])) as Array<{ limits: Limits }>;
  return rows[0]?.limits ?? {};
}

export async function saveLimits(query: SqlQuery, spaceId: string, limits: unknown): Promise<Limits> {
  const parsed = parseLimits(limits);
  await query(LIMITS_TABLE_SQL, []);
  await query(
    `INSERT INTO sticks_approval_limits (space_id, limits) VALUES ($1, $2)
     ON CONFLICT (space_id) DO UPDATE SET limits = EXCLUDED.limits, updated_at = now()`,
    [spaceId, JSON.stringify(parsed)],
  );
  await shareLimits(query, spaceId, parsed);
  return parsed;
}

/** The lines a Stick reads so it knows what it may do alone. Pure; tested. */
export function limitsPrompt(limits: Limits): string {
  const lines = (Object.keys(LIMIT_KINDS) as LimitKind[]).map((k) => {
    const cap = limits[k];
    const { unit, label } = LIMIT_KINDS[k];
    if (!cap || ALWAYS_ASK.includes(k)) return `- ${label}: always ask the owner.`;
    const amount = unit === "percent" ? `${cap}%` : unit === "count" ? `${cap}` : `R${cap.toLocaleString("en-ZA")}`;
    return `- ${label}: go ahead up to ${amount}, then tell the owner in the next brief; above that, ask.`;
  });
  return ["Approval limits the owner set:", ...lines, "- Tenders and anything that deletes data: always ask."].join("\n");
}

/** Writes [limitsPrompt] into each working Stick's memory in the space, so every run reads it. */
export async function shareLimits(query: SqlQuery, spaceId: string, limits: Limits): Promise<number> {
  const bots = (await query(`SELECT id, "userId" FROM bots WHERE "spaceId" = $1 AND "archivedAt" IS NULL`, [spaceId])) as Array<{ id: string; userId: string }>;
  const text = limitsPrompt(limits);
  const now = new Date();
  for (const b of bots) {
    await query(
      `INSERT INTO memory_documents (id, "spaceId", "userId", "botId", scope, path, content, revision, "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, 'bot', $5, $6, 1, $7, $7)
       ON CONFLICT ("spaceId", scope, "botId", path) DO UPDATE SET content = EXCLUDED.content, "updatedAt" = EXCLUDED."updatedAt"`,
      [randomBytes(12).toString("hex"), spaceId, b.userId, b.id, LIMITS_MEMORY_PATH, text, now],
    );
  }
  return bots.length;
}
