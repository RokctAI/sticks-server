// AI work that no credit is taken for, counted (agent queue item 753). Six kinds of short question go straight to the model
// gateway beside a chat run: picking the model for a task on Auto (model-chooser.ts), the second look before a risky step
// (second-look.ts), the summary of a sign-up's chat (onboarding-sessions.ts), new names for Sticks (names-stick.ts), the
// test of a new model version (model-follow.ts) and the answers suggested for a business's plan (plan-suggestions.ts). The platform pays for them, and nothing said how much they are. Summaries of chats are on the platform too; upstream keeps
// those itself (usage_records, "compaction"), so they are read from there.
//
// Counted only: no business is charged, asked or stopped. One row holds an hour of one kind for one business: how many, how
// many tokens and what they cost at the catalogue's price. Never a word, a person, a Stick or a chat. A question that got no
// answer (the gateway refused it, or it took too long) isn't in it. Only the platform's own owner sees the sums (home.ts).
import { modelsForRequest } from "../../../packages/adapters/src/runtime/pi/pi-runtime-models.ts";
import type { AnsweredCall } from "./model-chooser.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { ensureTable } from "./pulsar-link.js";

export type UnchargedKind = "model_choice" | "second_look" | "setup_summary" | "names" | "version_test" | "plan_suggestions";
/** What upstream calls the summary of a chat in usage_records. */
const COMPACTION = "compaction";

export const UNCHARGED_CALLS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_uncharged_calls (
  org_id text NOT NULL,
  kind text NOT NULL,
  model text NOT NULL,
  hour timestamptz NOT NULL,
  calls integer NOT NULL DEFAULT 0,
  tokens bigint NOT NULL DEFAULT 0,
  used_micros bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (org_id, kind, model, hour)
)`;
/** Longer than any figure looks back: the platform's balance is typed in again long before. */
export const KEPT_DAYS = 400;

export type Tokens = { input: number; output: number; cacheRead: number; cacheWrite: number };

const n = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
const part = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});

/** The tokens an answer says it used, Anthropic's way or OpenAI's; undefined when it says nothing. Pure; tested. */
export function tokensIn(answer: unknown): Tokens | undefined {
  const u = part(part(answer).usage);
  if ("prompt_tokens" in u) {
    // OpenAI counts what came from its cache inside the prompt.
    const cacheRead = n(part(u.prompt_tokens_details).cached_tokens);
    return { input: Math.max(0, n(u.prompt_tokens) - cacheRead), output: n(u.completion_tokens), cacheRead, cacheWrite: 0 };
  }
  if (!("input_tokens" in u)) return undefined;
  return { input: n(u.input_tokens), output: n(u.output_tokens), cacheRead: n(u.cache_read_input_tokens), cacheWrite: n(u.cache_creation_input_tokens) };
}

/** A model's price in dollars for a million tokens of each sort, from the catalogue every chat run is priced by. */
export function priceOf(provider: string, id: string): Tokens | undefined {
  try {
    const cost = modelsForRequest({ model: { provider, id } }, provider).getModel(provider, id)?.cost;
    return cost && { input: cost.input, output: cost.output, cacheRead: cost.cacheRead, cacheWrite: cost.cacheWrite };
  } catch {
    return undefined;
  }
}

/** Micro-dollars: a price in dollars for a million tokens is one in micro-dollars for a token. Pure; tested. */
export function costMicros(t: Tokens, price: Tokens): number {
  return Math.ceil(t.input * price.input + t.output * price.output + t.cacheRead * price.cacheRead + t.cacheWrite * price.cacheWrite);
}

/** Writes one answered question down with the business of the chat or Stick it was for, or the one named; without one it is the platform's own. */
export async function recordUncharged(query: SqlQuery, kind: UnchargedKind, call: AnsweredCall, now: Date = new Date()): Promise<void> {
  const used = tokensIn(call.answer);
  if (!used) return;
  const price = call.price ?? priceOf(call.tier.provider, call.tier.id);
  await ensureTable(query, UNCHARGED_CALLS_TABLE_SQL);
  await query(
    `INSERT INTO sticks_uncharged_calls AS c (org_id, kind, model, hour, calls, tokens, used_micros)
     VALUES (COALESCE(
       (SELECT s."organizationId" FROM threads t JOIN spaces s ON s.id = t."spaceId" WHERE t.id = $1),
       (SELECT s."organizationId" FROM bots b JOIN spaces s ON s.id = b."spaceId" WHERE b.id = $1),
       (SELECT o.id FROM organization o WHERE o.id = $1), ''), $2, $3, date_trunc('hour', $4::timestamptz), 1, $5, $6)
     ON CONFLICT (org_id, kind, model, hour) DO UPDATE
       SET calls = c.calls + 1, tokens = c.tokens + EXCLUDED.tokens, used_micros = c.used_micros + EXCLUDED.used_micros`,
    [call.about ?? "", kind, `${call.tier.provider}/${call.tier.id}`, now, used.input + used.output + used.cacheRead + used.cacheWrite, price ? costMicros(used, price) : 0],
  );
}

/** What gatewayAsk tells after each answer, for one kind. It never holds the answer up, and a failure only leaves a line. */
export const countUncharged = (query: SqlQuery, kind: UnchargedKind) => (call: AnsweredCall): void => {
  void recordUncharged(query, kind, call).catch((error) => console.error(JSON.stringify({ level: "warn", event: "uncharged_call_not_counted", kind, error: String(error) })));
};

/** At start: the table is there, and hours nobody looks back to go. */
export async function startUncharged(query: SqlQuery, now: Date = new Date()): Promise<void> {
  await ensureTable(query, UNCHARGED_CALLS_TABLE_SQL);
  await query(`DELETE FROM sticks_uncharged_calls WHERE hour < $1`, [new Date(now.getTime() - KEPT_DAYS * 86_400_000)]);
}

type Row = { kind: string; calls: number | string; used: number | string };

/** Per kind since `since`, over every business: how many and what they cost, in micro-dollars. `model` narrows it to models with that in their name. */
async function unchargedRows(query: SqlQuery, since: Date, model = ""): Promise<Row[]> {
  await ensureTable(query, UNCHARGED_CALLS_TABLE_SQL);
  return (await query(
    `SELECT kind, SUM(calls)::int AS calls, SUM(used_micros) AS used FROM sticks_uncharged_calls
      WHERE hour >= date_trunc('hour', $1::timestamptz) AND model ILIKE '%' || $3 || '%' GROUP BY kind
     UNION ALL
     SELECT 'chat_summary', COUNT(*)::int, COALESCE(SUM("costUsd"), 0) * 1000000 FROM usage_records
      WHERE "operationKind" = '${COMPACTION}' AND "createdAt" >= $2::timestamp(3) AND model ILIKE '%' || $3 || '%'
        AND COALESCE(billing, 'deployment') IN ('credits', 'deployment')
     HAVING COUNT(*) > 0`,
    // usage_records keeps UTC wall time without a zone (cycle-usage.ts).
    [since, since.toISOString(), model],
  )) as Row[];
}

/** What it cost since then, in micro-dollars. */
export async function unchargedMicros(query: SqlQuery, since: Date, model?: string): Promise<number> {
  return (await unchargedRows(query, since, model)).reduce((sum, r) => sum + Number(r.used), 0);
}

const dollars = (micros: number) => Math.round(micros / 10_000) / 100;

export type NotCharged = { usd: number; percent: number | null; kinds: Array<{ kind: string; calls: number; usd: number }> };

/** The sums for the platform's owner. `percent`: how much comes on top of each hundred that the businesses' own runs cost; null before there are any. */
export async function notCharged(query: SqlQuery, since: Date): Promise<NotCharged> {
  const rows = (await unchargedRows(query, since)).map((r) => ({ kind: r.kind, calls: Number(r.calls), micros: Number(r.used) })).sort((a, b) => b.micros - a.micros || a.kind.localeCompare(b.kind));
  const micros = rows.reduce((sum, r) => sum + r.micros, 0);
  const [paid] = (await query(`SELECT COALESCE(SUM(used_micros), 0) AS used FROM sticks_credit_runs WHERE created_at >= $1`, [since])) as Array<{ used: number | string }>;
  const runs = Number(paid?.used ?? 0);
  return {
    usd: dollars(micros),
    percent: runs > 0 ? Math.round((micros / runs) * 1000) / 10 : null,
    kinds: rows.map((r) => ({ kind: r.kind, calls: r.calls, usd: dollars(r.micros) })),
  };
}

type SummaryModel = { provider: string; id: string; connectionId?: string | null; oauth?: unknown };

/**
 * Summaries of chats run on the cheapest Auto model (patch 0135): they are on the platform, and ran on whatever model the
 * Stick was set to. A model somebody connected themselves, and one of another provider, stay as they are. What belonged to the
 * other model (its size, price and thinking) goes; the way to the gateway stays. Pure; tested.
 */
export function summaryModel<M extends SummaryModel>(cheapest: { provider: string; id: string } | undefined, model: M): M {
  if (!cheapest || model.provider !== cheapest.provider || model.id === cheapest.id || model.connectionId || model.oauth) return model;
  const { contextWindow: _w, maxTokens: _m, cost: _c, reasoning: _r, thinkingLevel: _t, cacheCapabilities: _k, acceptsImages: _i, maxImagesPerPrompt: _p, ...way } = model as M & Record<string, unknown>;
  return { ...way, id: cheapest.id } as unknown as M;
}
