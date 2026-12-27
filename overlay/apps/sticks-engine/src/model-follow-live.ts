// What model-follow.ts asks of the world: the provider's list, its price page and the test of a new version through the
// model gateway, the rows in the engine's database, and the platform owner's chat with their senior chief of staff.
import { modelsForRequest } from "../../../packages/adapters/src/runtime/pi/pi-runtime-models.ts";
import { bundledModels, sticksModelVersions } from "../../../packages/adapters/src/models/sticks-model-versions.ts";
import { claudeStatus } from "./claude-status.js";
import type { AnsweredCall } from "./model-chooser.js";
import { type Card, type Cost, familyEntries, type FollowDeps, type Listed, ModelFollower, priceOnPage, type Verdict, VERSION_ACTIONS, type VersionRow, type VersionStore } from "./model-follow.js";
import { seniorChiefOfOwner } from "./new-business-news.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { ensureTable } from "./pulsar-link.js";
import { accountKind, OUT_OF_CREDIT_PATTERNS } from "./reliability.js";
import type { AskCard } from "./tender-ask-store.js";
import type { Lead, PostedAsk } from "./tender-asks.js";

export const MODEL_VERSIONS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_model_versions (
  provider text NOT NULL,
  family text NOT NULL,
  id text NOT NULL,
  state text NOT NULL,
  card jsonb NOT NULL,
  agreed jsonb,
  told text NOT NULL DEFAULT '',
  back integer NOT NULL DEFAULT 0,
  since timestamptz NOT NULL DEFAULT now(),
  ask jsonb,
  PRIMARY KEY (provider, family, id)
)`;
export const VERSION_TASK = "New model version (posted without a model turn)";

/** Where a provider says its prices, as Markdown. */
const PRICE_PAGES: Readonly<Record<string, string>> = { anthropic: "https://platform.claude.com/docs/en/about-claude/pricing.md" };

const fromJson = <T>(v: unknown): T | undefined => (v == null ? undefined : ((typeof v === "string" ? JSON.parse(v) : v) as T));

export function sqlVersionStore(query: SqlQuery): VersionStore {
  return {
    async all() {
      await ensureTable(query, MODEL_VERSIONS_TABLE_SQL);
      const rows = (await query(`SELECT * FROM sticks_model_versions`)) as Array<Record<string, unknown>>;
      return rows.map((r) => ({
        provider: String(r.provider), family: String(r.family), id: String(r.id), state: r.state as VersionRow["state"], told: String(r.told), back: Number(r.back),
        since: new Date(r.since as string), card: fromJson<Card>(r.card)!, agreed: fromJson<Cost>(r.agreed), ask: fromJson<NonNullable<VersionRow["ask"]>>(r.ask),
      }));
    },
    async save(r) {
      await query(
        `INSERT INTO sticks_model_versions (provider, family, id, state, card, agreed, told, back, since, ask)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9, $10::jsonb)
         ON CONFLICT (provider, family, id) DO UPDATE SET state = EXCLUDED.state, card = EXCLUDED.card, agreed = EXCLUDED.agreed,
           told = EXCLUDED.told, back = EXCLUDED.back, since = EXCLUDED.since, ask = EXCLUDED.ask`,
        [r.provider, r.family, r.id, r.state, JSON.stringify(r.card), r.agreed ? JSON.stringify(r.agreed) : null, r.told, r.back, r.since, r.ask ? JSON.stringify(r.ask) : null],
      );
    },
  };
}

type Gateway = { baseFor: (provider: string) => string; headersFor: (provider: string) => Record<string, string>; fetchFn?: typeof fetch };

const ANTHROPIC = { "anthropic-version": "2023-06-01" };
const extra = (provider: string) => (provider === "anthropic" ? ANTHROPIC : {});

/** Every page of the provider's own list; undefined when it doesn't answer or answers something else. */
export async function listModels(gw: Gateway, provider: string): Promise<Listed[] | undefined> {
  const out: Listed[] = [];
  let after = "";
  for (let page = 0; page < 10; page++) {
    const query = provider === "anthropic" ? `?limit=1000${after ? `&after_id=${encodeURIComponent(after)}` : ""}` : "";
    const r = await (gw.fetchFn ?? fetch)(`${gw.baseFor(provider)}/v1/models${query}`, { headers: { ...gw.headersFor(provider), ...extra(provider) }, signal: AbortSignal.timeout(20_000) });
    if (!r.ok) return undefined;
    const j = (await r.json()) as { data?: unknown; has_more?: boolean; last_id?: string };
    if (!Array.isArray(j.data)) return undefined;
    out.push(...(j.data as Listed[]).filter((m) => typeof m?.id === "string"));
    if (!j.has_more || !j.last_id || j.last_id === after) return out;
    after = j.last_id;
  }
  return out;
}

export async function pagePrice(provider: string, name: string, fetchFn: typeof fetch = fetch): Promise<Cost | undefined> {
  const page = PRICE_PAGES[provider];
  if (!page) return undefined;
  const r = await fetchFn(page, { signal: AbortSignal.timeout(20_000) });
  return r.ok ? priceOnPage(await r.text(), name) : undefined;
}

/** Everyday text of the kinds Sticks read: words, figures, a table and a little code. */
const COUNT_TEXT = [
  "Good morning. Please send the quote for the Musina job to the customer before noon and copy me in.",
  "Môre! Kan julle asseblief die faktuur vir Desember stuur? Ngiyabonga kakhulu.",
  "| Item | Qty | Price |\n| --- | --- | --- |\n| Cement 50 kg | 24 | R112.50 |\n| River sand | 6 m3 | R480.00 |",
  '{"doctype":"Sales Invoice","customer":"Thandi Trading","due_date":"2027-01-31","items":[{"item_code":"DEL-01","qty":3,"rate":249.99}]}',
  "for (const line of lines) total += line.qty * line.rate; // VAT is added after",
].join("\n\n").repeat(4);

async function countTokens(gw: Gateway, provider: string, id: string): Promise<number | undefined> {
  // Nobody else says how it counts without a paid question; its price is compared as it stands.
  if (provider !== "anthropic") return 1;
  const r = await (gw.fetchFn ?? fetch)(`${gw.baseFor(provider)}/v1/messages/count_tokens`, {
    method: "POST",
    headers: { "content-type": "application/json", ...gw.headersFor(provider), ...ANTHROPIC },
    body: JSON.stringify({ model: id, messages: [{ role: "user", content: COUNT_TEXT }] }),
    signal: AbortSignal.timeout(20_000),
  });
  const n = r.ok ? ((await r.json()) as { input_tokens?: unknown }).input_tokens : undefined;
  return typeof n === "number" && n > 0 ? n : undefined;
}

/** A red square, 64 by 64. */
const RED_SQUARE = "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAT0lEQVR42u3PQQkAAAgEsItw/dMZxQi+hcEKLNO+FgEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQGBywLQTQDx3uY1cQAAAABJRU5ErkJggg==";
const CODE = "K7-4192";
const TOOL = { name: "read_label", description: "Reads the code on the label of a box in the store room.", parameters: { type: "object", properties: { box: { type: "string", description: "The box, such as blue" } }, required: ["box"] } };
/** Not the model's own doing: busy, down, no way through, our key or our balance. */
const LATER = /\b(401|402|403|408|409|429|5\d\d)\b|overloaded|rate.?limit|too many requests|timed? ?out|timeout|abort|network|fetch failed|socket|ECONN|ENOTFOUND|EAI_AGAIN|connection|no api key|not configured/i;

type Reply = { role: "assistant"; content: Array<{ type: string; text?: string; name?: string; id?: string; arguments?: Record<string, unknown> }>; stopReason?: string; errorMessage?: string; usage?: { input: number; output: number; cacheRead: number; cacheWrite: number } };
type Ask = (messages: unknown[], reasoning: "low" | "high") => Promise<Reply>;

const later = (error: string) => LATER.test(error) || OUT_OF_CREDIT_PATTERNS.some((p) => error.toLowerCase().includes(p));

/** The short test: a tool, then its answer and a picture, with less and more thinking, as in a chat. Exported for its test. */
export async function tryModel(ask: Ask, pictures: boolean, log?: (error: string) => void): Promise<Verdict> {
  const once = async (): Promise<Verdict> => {
    const reply = async (messages: unknown[], reasoning: "low" | "high"): Promise<Reply | Verdict> => {
      const r = await ask(messages, reasoning).catch((error) => ({ role: "assistant" as const, content: [], stopReason: "error", errorMessage: String(error) }) as Reply);
      if (r.stopReason !== "error" && r.stopReason !== "aborted") return r;
      const error = r.errorMessage ?? "";
      log?.(error.slice(0, 300));
      return !error || later(error) ? { kind: "later" } : { kind: "failed", why: "it refused what Sticks send it" };
    };
    const first = { role: "user", content: `Use ${TOOL.name} for the blue box. Don't guess the code.`, timestamp: Date.now() };
    const a = await reply([first], "low");
    if ("kind" in a) return a;
    const call = a.content.find((c) => c.type === "toolCall" && c.name === TOOL.name);
    if (!call?.id || !/blue/i.test(String(call.arguments?.box ?? ""))) return { kind: "failed", why: "it didn't use a tool when it was asked to" };
    const result = { role: "toolResult", toolCallId: call.id, toolName: TOOL.name, content: [{ type: "text", text: `The label says ${CODE}.` }], isError: false, timestamp: Date.now() };
    const then = {
      role: "user",
      content: pictures
        ? [{ type: "text", text: "Now answer in one line: the code on the label, and the one colour of this picture in English." }, { type: "image", data: RED_SQUARE, mimeType: "image/png" }]
        : "Now answer in one line: the code on the label.",
      timestamp: Date.now(),
    };
    const b = await reply([first, a, result, then], "high");
    if ("kind" in b) return b;
    const said = b.content.map((c) => c.text ?? "").join(" ");
    if (!said.trim()) return { kind: "failed", why: "it gave no answer" };
    if (!said.includes(CODE)) return { kind: "failed", why: "it lost what a tool had told it" };
    if (pictures && !/\bred\b/i.test(said)) return { kind: "failed", why: "it didn't read a picture" };
    return { kind: "ok" };
  };
  const verdict = await once();
  // A slip can happen to any model, so one more go before it counts.
  return verdict.kind === "failed" ? once() : verdict;
}

/** Runs that ended since then. In trouble: failed, or helped out by another of the platform's models. Out of credit isn't. */
export async function recentRuns(query: SqlQuery, provider: string, id: string, since: Date) {
  const rows = (await query(
    `SELECT (r."modelProvider" = $1 AND r."modelId" = $2) AS mine, r.status::text AS status, r.error,
            EXISTS (SELECT 1 FROM usage_records u WHERE u."runId" = r.id AND u."operationKind" = 'answer' AND u.model <> r."modelId") AS moved
       FROM runs r WHERE r."startedAt" >= $3::timestamp(3) AND r.status::text IN ('completed', 'failed') AND r."modelId" IS NOT NULL
      ORDER BY r."startedAt" DESC LIMIT 2000`,
    [provider, id, since.toISOString()],
  )) as Array<{ mine: boolean; status: string; error: string | null; moved: boolean }>;
  const count = (mine: boolean) => {
    const runs = rows.filter((r) => r.mine === mine && !(r.status === "failed" && accountKind(r.error)));
    return { runs: runs.length, trouble: runs.filter((r) => r.status === "failed" || r.moved).length };
  };
  return { mine: count(true), others: count(false) };
}

export type LiveDeps = Gateway & {
  query: SqlQuery;
  env: NodeJS.ProcessEnv;
  postNote: (lead: Lead, text: string) => Promise<void>;
  postAsk: (lead: Lead, text: string, detail: string, card: AskCard) => Promise<PostedAsk | undefined>;
  closeAsk: (a: PostedAsk & { answer: string }) => Promise<void>;
  withdrawAsk: (a: PostedAsk) => Promise<void>;
  /** The test's questions, counted with the other work no credit is taken for (uncharged-calls.ts). */
  answered: (call: AnsweredCall) => void;
  log: (msg: string, fields: Record<string, unknown>) => void;
  now?: () => Date;
};

const bundled = (provider: string) => bundledModels(provider) as unknown as readonly Card[];

/** The follower of this engine's settings, or undefined when no entry names a family. Throws on a family nobody knows. */
export async function startModelFollower(d: LiveDeps): Promise<ModelFollower | undefined> {
  const entries = familyEntries([d.env.STICKS_AUTO_MODELS, d.env.STICKS_BACKUP_MODELS], (p, id) => bundled(p).some((c) => c.id === id));
  if (!entries.length) return undefined;
  const senior = () => seniorChiefOfOwner(d.query, d.env);
  const deps: FollowDeps = {
    bundled,
    store: sqlVersionStore(d.query),
    list: async (provider) => (provider === "anthropic" && claudeStatus.down ? undefined : listModels(d, provider)),
    pagePrice: (provider, name) => pagePrice(provider, name, d.fetchFn),
    countTokens: (provider, id) => countTokens(d, provider, id),
    check: (card) => {
      const models = modelsForRequest({ model: { provider: card.provider, id: card.id } }, card.provider);
      const baseUrl = models.getModels(card.provider)[0]?.baseUrl ?? card.baseUrl;
      const ask: Ask = async (messages, reasoning) => {
        const context = { systemPrompt: "You help in a store room. Follow the instructions exactly.", messages, tools: [TOOL] };
        const r = (await models.completeSimple({ ...card, baseUrl } as never, context as never, { reasoning, maxTokens: 4_000, maxRetries: 1, timeoutMs: 120_000 } as never)) as unknown as Reply;
        if (r.usage) {
          d.answered({
            tier: { provider: card.provider, id: card.id },
            price: card.cost,
            answer: { usage: { input_tokens: r.usage.input, output_tokens: r.usage.output, cache_read_input_tokens: r.usage.cacheRead, cache_creation_input_tokens: r.usage.cacheWrite } },
          });
        }
        return r;
      };
      return tryModel(ask, card.input.includes("image"), (error) => d.log("model version test refused", { id: card.id, error }));
    },
    recent: (provider, id, since) => (provider === "anthropic" && claudeStatus.down ? Promise.resolve({ mine: { runs: 0, trouble: 0 }, others: { runs: 0, trouble: 0 } }) : recentRuns(d.query, provider, id, since)),
    tell: async (text) => {
      const lead = await senior();
      if (!lead) return false;
      await d.postNote(lead, text);
      return true;
    },
    ask: async (text, detail) => {
      const lead = await senior();
      const ask = lead && (await d.postAsk(lead, text, detail, { actions: VERSION_ACTIONS, task: VERSION_TASK }));
      return ask ? { ...ask, userId: lead!.userId } : undefined;
    },
    closeAsk: ({ runId, messageId }, answer) => d.closeAsk({ runId, messageId, answer }),
    withdrawAsk: ({ runId, messageId }) => d.withdrawAsk({ runId, messageId }),
    publish: (added) => {
      sticksModelVersions.added = added as never;
      sticksModelVersions.revision += 1;
    },
    log: d.log,
    ...(d.now ? { now: d.now } : {}),
  };
  const follower = new ModelFollower(deps);
  await follower.start(entries);
  sticksModelVersions.current = follower.current;
  return follower;
}
