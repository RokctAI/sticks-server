// Auto picks the model per task (Ray, 2026-12-06). A Stick left on Auto runs on the cheapest model; when a new
// task comes in, that same cheapest model is shown only the task and the model the chat is on, and answers with
// a model family ("haiku", "sonnet", "opus": names taken from the configured models, never hard-coded here). The
// run then goes to that model with the full chat. One choice per task: the same task text in the same chat keeps
// its choice, so a task does not jump between models half way. Any failure keeps the cheap model.
//
// Regular work goes by itself, not by the chat it runs in (agent queue item 752): one hard question used to leave every
// brief and every mail check on the strongest model until the person wrote again. The engine's own routines (the
// brief, the mail check and so on, OWN_ROUTINES) stay on the cheapest model; one that a person set up is chosen for from
// its own prompt, once.
//
// Upstream calls `sticksModelChoosers` (patch 0031) just before a run's model starts.
import { currentModelId } from "../../../packages/adapters/src/models/sticks-model-versions.ts";

import { FOLLOW_UP_NAME } from "./follow-up-watch.js";
import { BRIEF_NAME, INBOX_WATCH_NAME } from "./lead-stick.js";
import { PERSONALIZE_NAME } from "./personalize.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { REVIEW_NAME } from "./weekly-review.js";

/** One model on the Auto ladder, cheapest first. `id` is read when it is used: a followed family's version may move on (model-follow.ts), so never copy a tier. */
export type AutoTier = { provider: string; id: string; family: string };

export type ChooseInput = { runId: string; threadId: string; provider: string; id: string };
export type Chosen = { provider: string; id: string };

/**
 * Parses STICKS_AUTO_MODELS: comma-separated `provider/id`, cheapest first. Families are derived. An entry without a
 * version ("anthropic/opus") is that family's version of the moment.
 */
export function parseAutoTiers(raw: string | undefined): AutoTier[] {
  const items = (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const slash = s.indexOf("/");
      if (slash <= 0 || slash === s.length - 1) throw new Error(`STICKS_AUTO_MODELS entry needs provider/id: ${s}`);
      const [provider, named] = [s.slice(0, slash), s.slice(slash + 1)];
      return /\d/.test(named) ? { provider, id: named } : { provider, get id() { return currentModelId(provider, named); } };
    });
  if (items.length === 0) return [];
  const words = items.map((m) => m.id.toLowerCase().split(/[-_.]/).filter((w) => w && !/^\d+$/.test(w)));
  const shared = (words[0] ?? []).filter((w) => words.every((ws) => ws.includes(w)));
  const tiers = items.map((m, i) => {
    const own = (words[i] ?? []).filter((w) => !shared.includes(w)).join("-");
    return Object.assign(m, { family: own || m.id.toLowerCase().replace(/-\d{8}$/, "") });
  });
  const families = new Set(tiers.map((t) => t.family));
  if (families.size !== tiers.length) throw new Error("STICKS_AUTO_MODELS: two models share a family name");
  return tiers;
}

/** The question for the cheap model: the task, the current family, the families to pick from. */
export function choosePrompt(tiers: AutoTier[], current: string, task: string): string {
  const list = tiers.map((t) => t.family).join(", ");
  return [
    `Pick the model that should handle this task. Models, cheapest and fastest first: ${list}.`,
    `Use the cheapest model that will do the task well. Use a stronger one only for long, multi-step, or hard reasoning, writing, or coding work.`,
    `The chat is on ${current} now.`,
    `Answer with one word: the model name.`,
    ``,
    `Task:`,
    task.length > 2000 ? `${task.slice(0, 2000)}…` : task,
  ].join("\n");
}

/** The family named in the answer, or undefined when it names none or more than one. */
export function familyIn(tiers: AutoTier[], answer: string): AutoTier | undefined {
  const a = answer.toLowerCase();
  const hits = tiers.filter((t) => new RegExp(`(^|[^a-z0-9])${t.family.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z0-9]|$)`).test(a));
  return hits.length === 1 ? hits[0] : undefined;
}

const COMPLEX_WORDS = /\b(analy[sz]e|compare|research|plan|strategy|proposal|tender|report|audit|refactor|migrate|design|draft|write|build|implement|review|summari[sz]e|reconcile|forecast|step[- ]by[- ]step)\b/i;

/** A short, one-line ask with no hard-work word ("add a note", "what's on today"): it goes straight to the cheapest model, no chooser call. */
export function isSimpleAsk(task: string): boolean {
  return task.length <= 120 && !task.includes("\n") && !COMPLEX_WORDS.test(task);
}

export type ChooserDeps = {
  tiers: AutoTier[];
  /** What the run is asked to do (workOfRun), or undefined. */
  work: (run: { runId: string; threadId: string }) => Promise<Work | undefined>;
  /** Sends one prompt to the cheapest model and returns its text. `about`: the chat it is for. */
  ask: (tier: AutoTier, prompt: string, about?: string) => Promise<string>;
  /** Choices kept, by chat or routine; bounded. */
  memory?: Map<string, { task: string; chosen: AutoTier }>;
  log?: (msg: string, fields: Record<string, unknown>) => void;
  /** Writes each choice as a durable route event (harness.ts), so the switch can be measured per role. */
  record?: (choice: { runId: string; threadId: string; family: string; reason: string }) => void;
};

/** What a run is asked to do. `key` is what its choice is kept by; `regular`: the engine's own routine. */
export type Work = { key: string; text: string; regular?: boolean };

/** The routines that the engine gives a customer's Stick by itself. */
const OWN_ROUTINES: ReadonlySet<string> = new Set([BRIEF_NAME, INBOX_WATCH_NAME, FOLLOW_UP_NAME, REVIEW_NAME, PERSONALIZE_NAME]);

/**
 * The work of a run: a routine's own prompt when a routine started it, else the newest message the person wrote in the
 * chat (`latest`). A run that carries on after a person's task (keep-going, a renewal) stays with that task.
 */
export async function workOfRun(query: SqlQuery, run: { runId: string; threadId: string }, latest: (threadId: string) => Promise<string | undefined>): Promise<Work | undefined> {
  const rows = (await query(
    `SELECT r."trigger", r."routineId", ro.prompt, ro.name FROM runs r LEFT JOIN routines ro ON ro.id = r."routineId" WHERE r.id = $1`,
    [run.runId],
  )) as Array<{ trigger: string | null; routineId: string | null; prompt: string | null; name: string | null }>;
  const r = rows[0];
  if (r?.trigger === "routine" && r.routineId)
    return { key: `routine:${r.routineId}`, text: r.prompt ?? "", regular: OWN_ROUTINES.has(r.name ?? "") };
  const text = await latest(run.threadId);
  return text === undefined ? undefined : { key: run.threadId, text };
}

/** The chooser upstream calls; undefined keeps the model upstream selected. */
export function autoModelChooser(d: ChooserDeps) {
  const memory = d.memory ?? new Map<string, { task: string; chosen: AutoTier }>();
  const cheap = d.tiers[0];
  return async (input: ChooseInput): Promise<Chosen | undefined> => {
    if (!cheap || d.tiers.length < 2) return undefined;
    // Only a Stick on Auto (running the cheapest model) is chosen for.
    if (input.provider !== cheap.provider || input.id !== cheap.id) return undefined;
    try {
      const work = await d.work({ runId: input.runId, threadId: input.threadId });
      const task = work?.text.trim();
      if (!work || !task) return undefined;
      if (work.regular) {
        d.record?.({ runId: input.runId, threadId: input.threadId, family: cheap.family, reason: "regular work, no chooser call" });
        return undefined;
      }
      const kept = memory.get(work.key);
      let chosen = kept && kept.task === task ? kept.chosen : undefined;
      if (!chosen && isSimpleAsk(task)) {
        d.record?.({ runId: input.runId, threadId: input.threadId, family: cheap.family, reason: "simple ask, no chooser call" });
        return undefined;
      }
      if (!chosen) {
        chosen = familyIn(d.tiers, await d.ask(cheap, choosePrompt(d.tiers, cheap.family, task), input.threadId)) ?? cheap;
        memory.delete(work.key);
        memory.set(work.key, { task, chosen });
        while (memory.size > 500) memory.delete(memory.keys().next().value as string);
        d.log?.("auto model chosen", { runId: input.runId, family: chosen.family });
        d.record?.({ runId: input.runId, threadId: input.threadId, family: chosen.family, reason: chosen === cheap ? "kept cheapest" : "predicted harder task" });
      }
      return chosen === cheap ? undefined : { provider: chosen.provider, id: chosen.id };
    } catch (error) {
      d.log?.("auto model choice failed; staying on the cheapest", { runId: input.runId, error: String(error) });
      return undefined;
    }
  };
}

/** One question the gateway answered: the model, the chat or Stick it was about, and the whole answer. */
export type AnsweredCall = { tier: Pick<AutoTier, "provider" | "id">; about?: string | undefined; answer: unknown; /** Where the catalogue has none yet. */ price?: { input: number; output: number; cacheRead: number; cacheWrite: number } };

/** `ask` through the model gateway (gateway.ts): Anthropic messages or OpenAI chat completions, 8 tokens. */
export function gatewayAsk(opts: {
  baseFor: (provider: string) => string;
  headersFor: (provider: string) => Record<string, string>;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  /** The answer's length; the router needs one word (8), a summary more. */
  maxTokens?: number;
  /** Told after each answer, so work that no credit is taken for is counted (uncharged-calls.ts). */
  answered: (call: AnsweredCall) => void;
}) {
  const f = opts.fetchFn ?? fetch;
  return async (tier: AutoTier, prompt: string, about?: string): Promise<string> => {
    const signal = AbortSignal.timeout(opts.timeoutMs ?? 8000);
    const base = opts.baseFor(tier.provider);
    const headers = { "content-type": "application/json", ...opts.headersFor(tier.provider) };
    if (tier.provider === "anthropic") {
      const r = await f(`${base}/v1/messages`, {
        method: "POST",
        headers: { ...headers, "anthropic-version": "2023-06-01" },
        body: JSON.stringify({ model: tier.id, max_tokens: opts.maxTokens ?? 8, messages: [{ role: "user", content: prompt }] }),
        signal,
      });
      if (!r.ok) throw new Error(`gateway ${r.status}`);
      const j = (await r.json()) as { content?: Array<{ type: string; text?: string }> };
      opts.answered({ tier, about, answer: j });
      return (j.content ?? []).map((c) => c.text ?? "").join(" ");
    }
    const r = await f(`${base}/v1/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model: tier.id, max_tokens: opts.maxTokens ?? 8, messages: [{ role: "user", content: prompt }] }),
      signal,
    });
    if (!r.ok) throw new Error(`gateway ${r.status}`);
    const j = (await r.json()) as { choices?: Array<{ message?: { content?: string } }> };
    opts.answered({ tier, about, answer: j });
    return j.choices?.[0]?.message?.content ?? "";
  };
}
