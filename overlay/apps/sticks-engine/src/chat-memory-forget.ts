// What a chat came to is written away in its business's own Pulsar (end-of-day.ts, credits-low.ts). When the chat goes, that
// goes too (agent queue item 1019): a chat, a Stick, a group or an account that is deleted, and a chat that was emptied
// ("Clear chat", or old messages past the days a space keeps them). Chats go in many ways, most of them upstream's own code
// or the database's own cascade, so nothing is hung on each of them. A pass asks every business's Pulsar which chats it keeps
// something of (names only, never what), looks which of those are still here, and has the rest deleted. It keeps no list of
// its own, so what a Pulsar that was down still holds, or what was written before this existed, goes at the next pass.
import type { SqlQuery } from "./plugin-draft-store.js";
import { type PulsarTarget, pulsarCall, targetForOrg } from "./pulsar-link.js";
import { ensureTenantsTable } from "./tenants.js";

export const FORGET_EVERY_MS = 15 * 60_000;
/** Chats named in one call. */
const AT_ONCE = 500;
/** Answers of a Pulsar that has nothing for us: one from before these calls, and a business that has left it. */
const NOTHING_HERE = new Set(["not_found", "unknown_site"]);

export type KeptChat = { chat: string; round: number | null };
export type ForgetDeps = {
  query: SqlQuery;
  secret: string;
  /** The bundled engine's one Pulsar, for a business with none of its own on the network. */
  fallback?: { socketPath: string; tenant: string };
  call?: (target: PulsarTarget, path: string, body: Record<string, unknown>) => Promise<Record<string, unknown>>;
};
export type ForgetResult = { forgotten: number; failed: { tenant: string; reason: string }[] };

/** Pulsar's list, or undefined when the answer is not usable. */
export function parseKept(answer: Record<string, unknown>): KeptChat[] | undefined {
  if (answer.ok !== true || !Array.isArray(answer.chats)) return undefined;
  return answer.chats.flatMap((c: { chat?: unknown; round?: unknown } | null) =>
    typeof c?.chat === "string" && c.chat ? [{ chat: c.chat, round: Number.isInteger(c.round) ? (c.round as number) : null }] : [],
  );
}

/**
 * Those of `kept` that are to be forgotten. A chat stays while it is here and still has the summary that was written away:
 * emptying a chat drops its summary and starts a new round of it, also when it has been summarised again since.
 */
export async function goneChats(query: SqlQuery, kept: readonly KeptChat[]): Promise<string[]> {
  if (kept.length === 0) return [];
  const rows = (await query(
    `SELECT id, "historyCompactionGeneration" AS round FROM threads WHERE id = ANY($1::text[]) AND "historyCompactionSummary" IS NOT NULL`,
    [kept.map((k) => k.chat)],
  )) as Array<{ id: string; round: number }>;
  const here = new Map(rows.map((r) => [r.id, Number(r.round)]));
  return kept.filter((k) => !here.has(k.chat) || (k.round !== null && k.round !== here.get(k.chat))).map((k) => k.chat);
}

/** One pass over every business. One that fails is told in the result and tried again at the next pass; the others go on. */
export async function forgetGoneChats(deps: ForgetDeps): Promise<ForgetResult> {
  const { query, secret, fallback } = deps;
  const call = deps.call ?? ((target, path, body) => pulsarCall(target, path, secret, body));
  await ensureTenantsTable(query);
  const known = (await query(`SELECT tenant, org_id AS org FROM sticks_tenants ORDER BY tenant`, [])) as Array<{ tenant: string; org?: string }>;
  const tenants = known.length === 0 && fallback ? [{ tenant: fallback.tenant, org: undefined }] : known;
  const result: ForgetResult = { forgotten: 0, failed: [] };
  for (const { tenant, org } of tenants) {
    try {
      const target = await targetForOrg(query, org, fallback?.socketPath);
      if (!target) continue;
      const answer = await call(target, "/engram/chats", { tenant });
      const kept = parseKept(answer);
      if (!kept) {
        if (!NOTHING_HERE.has(String(answer.reason))) throw new Error(String(answer.reason ?? "no reason"));
        continue;
      }
      const gone = await goneChats(query, kept);
      for (let i = 0; i < gone.length; i += AT_ONCE) {
        const done = await call(target, "/engram/forget", { tenant, chats: gone.slice(i, i + AT_ONCE) });
        if (done.ok !== true) throw new Error(String(done.reason ?? "no reason"));
        result.forgotten += Number(done.forgotten) || 0;
      }
    } catch (error) {
      result.failed.push({ tenant, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return result;
}
