// Credits from Pulsar (brief task 12, spec 6 and 5.3 rows 2-3). A run spends from a block that Pulsar reserves:
// - run start: reserve(run, stick, user). A refusal means the run does not start, with Pulsar's reason;
// - each model call: the call's maximum cost comes off the block in memory, with no network call; once it is over, what it
//   really cost stands there instead (a call costs a small part of its maximum, so a job would seem out of credits early);
// - below 20 percent of the block: extend(run). A call goes on while anything is left; with nothing left it is upstream's
//   "credits exhausted" error. So a step is finished, and what it cost over the block is settled;
// - run end: settle(run, used_micros, usage), idempotent on the run id;
// - boot: settle again every run that was not settled (a crash between the last call and settle).
// Units are micro-dollars; 10,000 make one credit (1 credit = 1 US cent).
import { request } from "node:http";
import type { SqlQuery } from "./plugin-draft-store.js";
// The texts live in upstream's run-error.ts (patch 0018) so the web and mobile apps show them as the summary too.
import { STICKS_CREDIT_CAP_ERROR, STICKS_CREDITS_OUT_ERROR, STICKS_DAILY_CAP_ERROR, STICKS_PLAN_STOPPED_ERROR, STICKS_UNAVAILABLE_ERROR } from "../../../packages/core/src/runs/run-error.ts";

export const MICROS_PER_CREDIT = 10_000;
export const EXTEND_BELOW = 0.2;

export const CREDIT_RUNS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_credit_runs (
  run_id text PRIMARY KEY,
  block_micros bigint NOT NULL,
  used_micros bigint NOT NULL DEFAULT 0,
  usage jsonb,
  settled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
)`;
/** One statement per query: Prisma's raw query fails on several at once ("reading 'map'"). */
export const CREDIT_RUNS_STICK_SQL = `ALTER TABLE sticks_credit_runs ADD COLUMN IF NOT EXISTS stick_id text`;

/**
 * Reason codes Pulsar sends with a refusal. The person never sees the code or our own balance: they see a
 * friendly message (friendlyCreditsMessage). Work done before the refusal is kept; settle charges only what ran.
 */
export type RefusalCode = "tenant_credits_exhausted" | "stick_daily_cap" | "stick_credit_cap" | "plan_stopped" | "service_unavailable";

export function friendlyCreditsMessage(reason: string): string {
  switch (reason) {
    case "tenant_credits_exhausted":
    case "credits exhausted":
      return STICKS_CREDITS_OUT_ERROR;
    case "stick_daily_cap":
      return STICKS_DAILY_CAP_ERROR;
    case "stick_credit_cap":
      // An assigned Stick's share of the plan's credits (assigned-credits.ts); the engine refuses it, not Pulsar.
      return STICKS_CREDIT_CAP_ERROR;
    case "plan_stopped":
      // The business's plan is not paid, or has ended (agent queue item 496): more credits would not help.
      return STICKS_PLAN_STOPPED_ERROR;
    default:
      // service_unavailable (our platform balance or a model provider is down), or anything unknown.
      return STICKS_UNAVAILABLE_ERROR;
  }
}

export class CreditsRefused extends Error {
  /** The friendly text to show the person, never the raw reason. */
  readonly friendly: string;
  constructor(readonly reason: string) {
    super(friendlyCreditsMessage(reason));
    this.friendly = this.message;
    this.name = "CreditsRefused";
    // Patch 0018: upstream treats this as final (no backup model, no retry) and shows the message as the summary.
    (this as { sticksTerminal?: boolean }).sticksTerminal = true;
    // The real reason stays in the backend log only; the person sees the friendly text.
    console.error(JSON.stringify({ level: "warn", event: "credits_refused", reason }));
  }
}

export type Usage = { inputTokens?: number; outputTokens?: number; costUsd?: number; [k: string]: unknown };

/** What Pulsar answers. `balance_micros`, `low` and `renews_at` come only from /credits/balance. */
export type CreditsAnswer = {
  ok: boolean;
  block_micros?: number | undefined;
  reason?: string | undefined;
  balance_micros?: number | undefined;
  low?: boolean | undefined;
  used_percent?: number | undefined;
  /** The hub lets this tenant run on credit past its limit (credits-wrap-up.ts). */
  run_on_credit?: boolean | undefined;
  renews_at?: string | undefined;
  added_micros?: number | undefined;
  packs?: Array<{ product_id: string; credits: number; web_price_zar?: string }> | undefined;
  /** /credits/checkout: the web order ("pf:<id>", the purchase_token for top_up) and the PayFast form to post. */
  order?: string | undefined;
  checkout?: { url: string; fields: Record<string, string> } | undefined;
  /** /credits/cards: the tenant's saved cards, as handles; the hub keeps the tokens (Ray, 2026-12-04). */
  cards?: SavedCard[] | undefined;
};

/** The four Pulsar calls. Each answers {ok: true, block_micros?} or {ok: false, reason}. */
export interface CreditsTransport {
  call(path: "/credits/reserve" | "/credits/extend" | "/credits/settle" | "/credits/balance" | "/credits/packs" | "/credits/checkout" | "/credits/top_up" | "/credits/cards" | "/credits/pay_card" | "/credits/remove_card", body: Record<string, unknown>): Promise<CreditsAnswer>;
}

/** HTTP over the unix socket in STICKS_PULSAR_SOCKET, with the per-tenant engine secret. */
export function socketTransport(socketPath: string, secret: string, timeoutMs = 10_000): CreditsTransport {
  return {
    call: (path, body) =>
      new Promise((resolve, reject) => {
        const payload = JSON.stringify(body);
        const req = request(
          {
            socketPath,
            path,
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${secret}`, "content-length": Buffer.byteLength(payload) },
            timeout: timeoutMs,
          },
          (res) => {
            let text = "";
            res.setEncoding("utf8");
            res.on("data", (c: string) => (text += c));
            res.on("end", () => {
              try {
                const parsed = JSON.parse(text) as Omit<CreditsAnswer, "ok"> & { ok?: boolean };
                if (res.statusCode && res.statusCode >= 500) return reject(new Error(`pulsar answered HTTP ${res.statusCode}`));
                // Every field is passed on (packs, added_micros, order, checkout were dropped before).
                resolve({ ...parsed, ok: parsed.ok === true });
              } catch {
                reject(new Error(`pulsar answered HTTP ${res.statusCode} without JSON`));
              }
            });
          },
        );
        req.on("timeout", () => req.destroy(new Error("pulsar credits call timed out")));
        req.on("error", reject);
        req.end(payload);
      }),
  };
}

/** Converts a dollar bound to micro-dollars, rounding up. Unknown cost counts as one credit, so a call is never free. */
export function microsOf(maxCostUsd: number | undefined): number {
  if (maxCostUsd === undefined || !Number.isFinite(maxCostUsd) || maxCostUsd < 0) return MICROS_PER_CREDIT;
  // Added-up costs carry a speck of rounding (0.12000000000000009), which is no micro of its own.
  return Math.max(0, Math.ceil(maxCostUsd * 1_000_000 - 1e-6));
}

/**
 * What a step cost, in dollars; undefined when that can't be told. A step that was cut off (Stop, a dropped line) has no
 * bill, or one from before the answer was written: Anthropic's first event holds the prompt and a placeholder for the
 * answer. Then the engine's own low count (`countedTokens`) fills what the bill leaves out, at the model's prices
 * (`pricingSnapshot`). A step that never left costs nothing.
 */
export function stepCostUsd(usage: Usage): number | undefined {
  const rates = (usage.pricingSnapshot ?? {}) as Record<string, unknown>;
  const rate = (key: string) => {
    const v = rates[key];
    return typeof v === "number" && Number.isFinite(v) && v > 0 ? v / 1_000_000 : 0;
  };
  const tokens = (key: string) => (typeof usage[key] === "number" ? (usage[key] as number) : 0);
  const counted = (usage.countedTokens ?? {}) as { inputTokens?: number; outputTokens?: number };
  const unbilled = Math.max(0, (counted.outputTokens ?? 0) - tokens("outputTokens"));
  if (typeof usage.costUsd === "number") return usage.costUsd + unbilled * rate("output");
  const cacheRead = tokens("cacheReadTokens");
  const cacheWrite = tokens("cacheWriteTokens");
  const guessed = typeof usage.inputTokens === "number" ? 0 : Math.max(0, (counted.inputTokens ?? 0) - cacheRead - cacheWrite);
  const output = tokens("outputTokens") + unbilled;
  if (tokens("inputTokens") + guessed + cacheRead + cacheWrite + output === 0) return 0;
  if (rate("input") + rate("output") === 0) return undefined;
  // A prompt that nobody billed counts as read from the cache, the cheap way: a guess never costs a customer too much.
  return (
    tokens("inputTokens") * rate("input") +
    guessed * (rate("cacheRead") || rate("input")) +
    cacheRead * rate("cacheRead") +
    cacheWrite * rate("cacheWrite") +
    output * rate("output")
  );
}

/** One run's block. Shaped like upstream's ModelCallObserver (beforeCall/afterCall) so it can stand in for it. */
export class RunCredits {
  private remaining: number;
  private steps = 0;
  private extending: Promise<void> | undefined;
  private usage: Usage = {};
  private settled = false;
  /** The maximum taken off the block for each call that is still going. */
  private readonly going = new Map<string, number>();

  private constructor(
    private readonly t: CreditsTransport,
    private readonly query: SqlQuery,
    readonly runId: string,
    private block: number,
  ) {
    this.remaining = block;
  }

  /** Reserves a block for the run. Throws CreditsRefused with Pulsar's reason when it says no. */
  static async start(t: CreditsTransport, query: SqlQuery, run: { runId: string; stickId: string; userId: string }): Promise<RunCredits> {
    const r = await t.call("/credits/reserve", { run: run.runId, stick: run.stickId, user: run.userId });
    if (!r.ok || !r.block_micros) throw new CreditsRefused(r.reason ?? "credits refused");
    await query(CREDIT_RUNS_TABLE_SQL, []);
    await query(CREDIT_RUNS_STICK_SQL, []);
    await query(`INSERT INTO sticks_credit_runs (run_id, block_micros, stick_id) VALUES ($1, $2, $3) ON CONFLICT (run_id) DO NOTHING`, [run.runId, r.block_micros, run.stickId || null]);
    return new RunCredits(t, query, run.runId, r.block_micros);
  }

  /** Takes the call's maximum cost off the block. Asks Pulsar for more below 20 percent; throws once nothing is left. */
  async beforeCall(call: { maxCostUsd?: number; callId?: string }): Promise<string> {
    const cost = microsOf(call.maxCostUsd);
    if (this.remaining - Math.min(cost, this.block) < this.block * EXTEND_BELOW)
      await this.extend().catch((error) => {
        if (this.remaining <= 0) throw error;
      });
    if (this.remaining <= 0) throw new CreditsRefused("credits exhausted");
    this.remaining -= cost;
    this.steps += 1;
    const id = call.callId ?? `${this.runId}:${this.steps}`;
    this.going.set(id, cost);
    return id;
  }

  /** Records what the call really used, on the block too. A call that failed (no usage) gives its maximum back. */
  async afterCall(reservationId: string, usage: Usage | null): Promise<void> {
    const most = this.going.get(reservationId);
    this.going.delete(reservationId);
    let cost = usage ? microsOf(stepCostUsd(usage)) : 0;
    if (usage && typeof usage.costUsd !== "number") cost = Math.min(cost, most ?? cost); // our own count, never over the most
    if (most !== undefined) this.remaining += most - cost;
    if (!usage) return;
    const counted = { ...usage, costUsd: cost / 1_000_000 };
    for (const [k, v] of Object.entries(counted)) if (typeof v === "number") this.usage[k] = ((this.usage[k] as number) ?? 0) + v;
    await this.query(`UPDATE sticks_credit_runs SET used_micros = $2, usage = $3::jsonb WHERE run_id = $1`, [this.runId, this.usedMicros(), JSON.stringify(this.usage)]);
  }

  /** What the finished steps cost. */
  usedMicros(): number {
    return microsOf(this.usage.costUsd ?? 0);
  }

  /** Whether a step is still going. */
  get busy(): boolean {
    return this.going.size > 0;
  }

  /**
   * Asked before each extend (credits-run-hook.ts): may refuse (throw CreditsRefused) or answer the most to add, so a
   * run never spends past what is left unless the owner lets Sticks run on credit. Undefined adds the whole block.
   */
  beforeExtend: (() => Promise<number | undefined>) | undefined;

  private extend(): Promise<void> {
    this.extending ??= (async () => {
      try {
        const most = await this.beforeExtend?.();
        const r = await this.t.call("/credits/extend", { run: this.runId });
        if (!r.ok || !r.block_micros) throw new CreditsRefused(r.reason ?? "credits exhausted");
        const added = most === undefined ? r.block_micros : Math.max(0, Math.min(r.block_micros, most));
        this.remaining += added;
        this.block = added || r.block_micros;
        await this.query(`UPDATE sticks_credit_runs SET block_micros = block_micros + $2 WHERE run_id = $1`, [this.runId, added]);
      } finally {
        this.extending = undefined;
      }
    })();
    return this.extending;
  }

  /** Ends the run. Safe to call twice: the second call does nothing, and Pulsar dedupes on the run id. */
  async settle(): Promise<void> {
    if (this.settled) return;
    await settleRun(this.t, this.query, this.runId, this.usedMicros(), this.usage);
    this.settled = true;
  }
}

async function settleRun(t: CreditsTransport, query: SqlQuery, runId: string, used: number, usage: unknown): Promise<void> {
  const r = await t.call("/credits/settle", { run: runId, used_micros: used, usage });
  if (!r.ok) throw new Error(`settle refused: ${r.reason ?? "no reason"}`);
  await query(`UPDATE sticks_credit_runs SET settled_at = now() WHERE run_id = $1`, [runId]);
}

/** Boot pass: settles every run left unsettled by a crash. Returns how many were settled; failures stay for next boot. */
export async function settleLeftovers(t: CreditsTransport, query: SqlQuery): Promise<number> {
  await query(CREDIT_RUNS_TABLE_SQL, []);
  await query(CREDIT_RUNS_STICK_SQL, []);
  const rows = (await query(`SELECT run_id, used_micros, usage FROM sticks_credit_runs WHERE settled_at IS NULL`, [])) as Array<{
    run_id: string;
    used_micros: string | number;
    usage: unknown;
  }>;
  let n = 0;
  for (const row of rows) {
    try {
      await settleRun(t, query, row.run_id, Number(row.used_micros), row.usage ?? {});
      n += 1;
    } catch {
      // Left for the next boot pass.
    }
  }
  return n;
}

// Resume when credits renew (the owner's ruling 11-20: credits reset by cycle, e.g. monthly). A Stick stopped
// for credits is recorded here; when Pulsar says the tenant's credits renewed (a new cycle, or a top-up), every
// recorded Stick is woken and the record cleared.
export const CREDIT_PAUSED_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_credit_paused (
  bot_id text PRIMARY KEY,
  reason text NOT NULL,
  paused_at timestamptz NOT NULL DEFAULT now()
)`;
/** Where the refused run was, so the wake after renewal continues in the same chat (run hook, patch 0018). */
const CREDIT_PAUSED_WHERE_SQL = `ALTER TABLE sticks_credit_paused
  ADD COLUMN IF NOT EXISTS run_id text, ADD COLUMN IF NOT EXISTS thread_id text,
  ADD COLUMN IF NOT EXISTS space_id text, ADD COLUMN IF NOT EXISTS user_id text`;

export type PausedRun = { runId: string; threadId: string; spaceId: string; userId: string };

/** Records that a Stick stopped for credits or for its business's plan. An outage is not recorded. */
export async function recordCreditPause(query: SqlQuery, botId: string, reason: string, where?: PausedRun): Promise<boolean> {
  // credits_wrap_up: the Stick wrapped up near the limit (credits-wrap-up.ts) and carries on after the renewal.
  if (!["tenant_credits_exhausted", "credits exhausted", "stick_daily_cap", "credits_wrap_up", "plan_stopped"].includes(reason)) return false;
  await query(CREDIT_PAUSED_TABLE_SQL, []);
  await query(CREDIT_PAUSED_WHERE_SQL, []);
  await query(
    `INSERT INTO sticks_credit_paused (bot_id, reason, run_id, thread_id, space_id, user_id) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (bot_id) DO UPDATE SET reason = EXCLUDED.reason, paused_at = now(), run_id = EXCLUDED.run_id,
       thread_id = EXCLUDED.thread_id, space_id = EXCLUDED.space_id, user_id = EXCLUDED.user_id`,
    [botId, reason, where?.runId ?? null, where?.threadId ?? null, where?.spaceId ?? null, where?.userId ?? null],
  );
  return true;
}

/**
 * Credits renewed: wakes every paused Stick (for "stick_daily_cap", only when scope is "day" or "all") and clears
 * each record after its wake succeeded. Returns the Sticks woken. A failed wake stays recorded for the next renewal.
 */
export async function resumeAfterRenewal(
  query: SqlQuery,
  scope: "cycle" | "day" | "all",
  wake: (botId: string, where?: PausedRun, reason?: string) => Promise<void>,
  org?: string,
): Promise<string[]> {
  await query(CREDIT_PAUSED_TABLE_SQL, []);
  await query(CREDIT_PAUSED_WHERE_SQL, []);
  const rows = (await query(
    `SELECT bot_id, reason, run_id, thread_id, space_id, user_id FROM sticks_credit_paused${pausedOf(org)} ORDER BY paused_at`,
    orgArgs(org),
  )) as Array<{ bot_id: string; reason: string; run_id: string | null; thread_id: string | null; space_id: string | null; user_id: string | null }>;
  const woken: string[] = [];
  for (const row of rows) {
    const daily = row.reason === "stick_daily_cap";
    if (scope === "cycle" && daily) continue;
    if (scope === "day" && !daily) continue;
    try {
      const where =
        row.run_id && row.thread_id && row.space_id && row.user_id
          ? { runId: row.run_id, threadId: row.thread_id, spaceId: row.space_id, userId: row.user_id }
          : undefined;
      await wake(row.bot_id, where, row.reason);
      await query(`DELETE FROM sticks_credit_paused WHERE bot_id = $1`, [row.bot_id]);
      woken.push(row.bot_id);
    } catch {
      // Stays paused; the next renewal tries again.
    }
  }
  return woken;
}

// Where the credits stand, for the app (Ray, 2026-11-30: the nav strip and the chat card). The app reads
// GET /internal/credits. States: "ok" (nothing paused), "out" (a Stick stopped for credits and they have not
// renewed since), "back" (they renewed after the pause; the owner can tell the Sticks to carry on). "low" needs
// the balance from Pulsar: creditsView() asks /credits/balance and adds "low" and renews_at.
// The run hooks (patch 0018, credits-run-hook.ts) record a refused run's pause with its chat, and the renewal
// wakes each paused Stick in that chat.
export const CREDIT_RENEWALS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_credit_renewals (
  id integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  cycle_at timestamptz,
  day_at timestamptz
)`;

/** One tenant's renewals on a shared engine (Pulsar names its site). The single row above is a bundled engine's. */
export const CREDIT_RENEWALS_ORG_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_credit_renewals_org (
  org text PRIMARY KEY,
  cycle_at timestamptz,
  day_at timestamptz
)`;

/** Limits paused rows to one tenant's Sticks (its engine organization) when org is given. */
const pausedOf = (org: string | undefined) =>
  org === undefined ? "" : ` WHERE bot_id IN (SELECT b.id FROM bots b JOIN spaces s ON s.id = b."spaceId" WHERE s."organizationId" = $1)`;
const orgArgs = (org: string | undefined) => (org === undefined ? [] : [org]);

export type CreditsView = { state: "ok" | "out" | "back" | "low"; renews_at?: string; balance?: number; percent?: number };

/** Micro-dollars to whole credits (10,000 micros make one credit). */
export const microsToCredits = (m: number): number => Math.floor(m / 10_000);

/** Fewer credits than this and no Stick can start: the smallest block Pulsar holds for a run (core credits_wallet.py). */
const LEAST_USABLE_MICROS = 5 * MICROS_PER_CREDIT;

/**
 * The state for the app with the balance from Pulsar (`/credits/balance`): "low" when nothing is paused and Pulsar
 * says the balance is low, plus `renews_at` when Pulsar gives it. "out" only while the credits really are used up: a
 * Stick is also stopped when the runs of others hold the last of them, and what those did not use comes back (Claude
 * Duet, 2026-12-26, queue item 720: "You have used all your credits" stood there until the renewal with some left). Pulsar being unreachable only drops those two:
 * the paused/renewed state still answers.
 */
export async function creditsView(query: SqlQuery, t?: CreditsTransport, org?: string): Promise<CreditsView> {
  const view = await creditsState(query, org);
  if (!t) return view;
  try {
    const r = await t.call("/credits/balance", {});
    if (!r.ok) return view;
    const left = view.state === "out" && (r.balance_micros ?? 0) >= LEAST_USABLE_MICROS;
    return {
      state: (left || view.state === "ok") && r.low === true ? "low" : left ? "ok" : view.state,
      ...(r.renews_at ? { renews_at: r.renews_at } : {}),
      ...(typeof r.balance_micros === "number" ? { balance: microsToCredits(r.balance_micros) } : {}),
      // How much of the plan's pool is used, for the app's battery fill (Ray 2026-12-11).
      ...(typeof r.used_percent === "number" ? { percent: r.used_percent } : {}),
    };
  } catch {
    return view;
  }
}

/**
 * Notes that credits renewed now (Pulsar's POST /internal/credits/renewed), before any Stick is woken. A "cycle"
 * renewal covers tenant credits, a "day" renewal covers a Stick's daily cap, "all" covers both.
 */
export async function recordRenewal(query: SqlQuery, scope: "cycle" | "day" | "all", at: Date = new Date(), org?: string): Promise<void> {
  if (org !== undefined) {
    await query(CREDIT_RENEWALS_ORG_TABLE_SQL, []);
    await query(
      `INSERT INTO sticks_credit_renewals_org (org, cycle_at, day_at) VALUES ($3, $1, $2)
       ON CONFLICT (org) DO UPDATE SET cycle_at = COALESCE($1, sticks_credit_renewals_org.cycle_at), day_at = COALESCE($2, sticks_credit_renewals_org.day_at)`,
      [scope === "day" ? null : at, scope === "cycle" ? null : at, org],
    );
    return;
  }
  await query(CREDIT_RENEWALS_TABLE_SQL, []);
  await query(
    `INSERT INTO sticks_credit_renewals (id, cycle_at, day_at) VALUES (1, $1, $2)
     ON CONFLICT (id) DO UPDATE SET cycle_at = COALESCE($1, sticks_credit_renewals.cycle_at), day_at = COALESCE($2, sticks_credit_renewals.day_at)`,
    [scope === "day" ? null : at, scope === "cycle" ? null : at],
  );
}

/**
 * The state for the app, from the recorded pauses and the renewals. Every pause must have been renewed after it
 * was recorded (its own kind of renewal) for the state to be "back"; one still waiting makes it "out".
 */
export async function creditsState(query: SqlQuery, org?: string): Promise<CreditsView> {
  await query(CREDIT_PAUSED_TABLE_SQL, []);
  await query(CREDIT_RENEWALS_TABLE_SQL, []);
  const paused = (await query(`SELECT reason, paused_at FROM sticks_credit_paused${pausedOf(org)}`, orgArgs(org))) as Array<{ reason: string; paused_at: Date | string }>;
  if (paused.length === 0) return { state: "ok" };
  type Renewed = Array<{ cycle_at: Date | string | null; day_at: Date | string | null }>;
  const renewed = [...((await query(`SELECT cycle_at, day_at FROM sticks_credit_renewals WHERE id = 1`, [])) as Renewed)];
  if (org !== undefined) {
    await query(CREDIT_RENEWALS_ORG_TABLE_SQL, []);
    renewed.push(...((await query(`SELECT cycle_at, day_at FROM sticks_credit_renewals_org WHERE org = $1`, [org])) as Renewed));
  }
  const at = (v: Date | string | null | undefined) => (v ? new Date(v).getTime() : -Infinity);
  // The bundled engine's single row and the tenant's own row: the later renewal counts.
  const cycle = Math.max(-Infinity, ...renewed.map((x) => at(x.cycle_at)));
  const day = Math.max(-Infinity, ...renewed.map((x) => at(x.day_at)));
  const waiting = paused.filter((p) => {
    // A stopped plan is not a matter of credits: the app would offer to buy some. The refused chat says why.
    if (p.reason === "plan_stopped") return false;
    const renewedAt = p.reason === "stick_daily_cap" ? Math.max(day, cycle) : cycle;
    return renewedAt < new Date(p.paused_at).getTime();
  });
  if (paused.every((p) => p.reason === "plan_stopped")) return { state: "ok" };
  if (waiting.length === 0) return { state: "back" };
  // Sticks that only wrapped up near the limit (credits-wrap-up.ts) have credits left: the app shows "low", not "out".
  return { state: waiting.every((p) => p.reason === "credits_wrap_up") ? "low" : "out" };
}

/**
 * The owner told the Sticks to carry on (the app's Continue button): clears the pauses, but only once credits
 * have renewed, so tapping early changes nothing. Returns true when it cleared.
 */
export async function acknowledgeCreditsBack(query: SqlQuery, org?: string): Promise<boolean> {
  if ((await creditsState(query, org)).state !== "back") return false;
  await query(`DELETE FROM sticks_credit_paused${pausedOf(org)}`, orgArgs(org));
  return true;
}

/**
 * For the run hook: a run was refused credits. Records the pause (credit reasons only) and returns the friendly
 * text the Stick posts in the chat. Called by credits-run-hook.ts when a refused run finishes.
 */
export async function onCreditsRefused(query: SqlQuery, botId: string, e: CreditsRefused, where?: PausedRun): Promise<string> {
  await recordCreditPause(query, botId, e.reason, where);
  return e.friendly;
}

// Top-up packs (Ray, 2026-12-01: paid packs when out; approved sheet .rokct/evidence/sticks-topup-renders in agent).
// Pulsar names the Google Play products and how many credits each adds; Google Play prices them in the app.

/** web_price_zar: also sold on the web through PayFast (absent: in the app through Google Play only). */
export type TopUpPack = { product_id: string; credits: number; web_price_zar?: string };

/** The packs on sale (Pulsar /credits/packs). No Pulsar or no answer: no packs, so the app shows none. */
export async function topUpPacks(t?: CreditsTransport): Promise<TopUpPack[]> {
  if (!t) return [];
  try {
    const r = await t.call("/credits/packs", {});
    if (!r.ok || !Array.isArray(r.packs)) return [];
    return r.packs.filter((k) => typeof k?.product_id === "string" && k.product_id !== "" && Number.isFinite(k.credits) && k.credits > 0);
  } catch {
    return [];
  }
}

export type WebCheckout = { ok: true; order: string; checkout: { url: string; fields: Record<string, string> } } | { ok: false; reason: string };

/**
 * A web purchase of a pack (Pulsar /credits/checkout, a once-off PayFast payment through the hub). The browser posts
 * checkout.fields to checkout.url; after PayFast sends it back, the app calls top_up with purchase_token = order.
 */
export async function webCheckout(t: CreditsTransport | undefined, productId: string, saveCard = false): Promise<WebCheckout> {
  if (!productId) return { ok: false, reason: "bad_request" };
  if (!t) return { ok: false, reason: "service_unavailable" };
  try {
    const r = await t.call("/credits/checkout", saveCard ? { product_id: productId, save_card: true } : { product_id: productId });
    if (r.ok && r.order && r.checkout?.url && r.checkout.fields) return { ok: true, order: r.order, checkout: r.checkout };
    return { ok: false, reason: r.reason ?? "service_unavailable" };
  } catch {
    return { ok: false, reason: "service_unavailable" };
  }
}

export type TopUpResult = { ok: true; added: number; balance?: number } | { ok: false; reason: string };

/**
 * Adds a bought pack (Pulsar /credits/top_up). Pulsar checks the Google Play token with Google, consumes it, and
 * must be idempotent on the token: the app may send the same purchase again after a dropped answer.
 */
export async function topUp(t: CreditsTransport | undefined, productId: string, purchaseToken: string, user: string): Promise<TopUpResult> {
  if (!t) return { ok: false, reason: "service_unavailable" };
  if (!productId || !purchaseToken) return { ok: false, reason: "bad_request" };
  const r = await t.call("/credits/top_up", { product_id: productId, purchase_token: purchaseToken, user });
  if (!r.ok) return { ok: false, reason: r.reason ?? "refused" };
  return {
    ok: true,
    added: microsToCredits(r.added_micros ?? 0),
    ...(typeof r.balance_micros === "number" ? { balance: microsToCredits(r.balance_micros) } : {}),
  };
}

// Saved cards (Ray, 2026-12-04: plans are bought in the hub and card tokens stay there). A web checkout with
// save_card keeps the card in the hub; the app then pays for packs with it. Only handles pass through here.

export type SavedCard = { card: string; label: string; default: boolean };

/** The tenant's saved cards (Pulsar /credits/cards, from the hub), the default first. None when Pulsar is down. */
export async function savedCards(t?: CreditsTransport): Promise<SavedCard[]> {
  if (!t) return [];
  try {
    const r = await t.call("/credits/cards", {});
    if (!r.ok || !Array.isArray(r.cards)) return [];
    return r.cards
      .filter((c) => typeof c?.card === "string" && c.card !== "")
      .map((c) => ({ card: c.card, label: String(c.label ?? ""), default: c.default === true }));
  } catch {
    return [];
  }
}

export type PayCardResult = { ok: true; added: number; balance?: number; order: string } | { ok: false; reason: string; order?: string };

/**
 * Buys a pack with a saved card (Pulsar /credits/pay_card): the hub charges the card and Pulsar adds the pack at once.
 * key is one per tap, so a retry after a dropped answer never charges twice. reason "pending": PayFast was slow; the
 * app polls top_up with the order.
 */
export async function payWithCard(t: CreditsTransport | undefined, productId: string, card: string, key: string, user: string): Promise<PayCardResult> {
  if (!productId || !card || !key) return { ok: false, reason: "bad_request" };
  if (!t) return { ok: false, reason: "service_unavailable" };
  let r: CreditsAnswer;
  try {
    r = await t.call("/credits/pay_card", { product_id: productId, card, key, user });
  } catch {
    return { ok: false, reason: "service_unavailable" };
  }
  if (!r.ok) return { ok: false, reason: r.reason ?? "card_declined", ...(r.order ? { order: r.order } : {}) };
  return {
    ok: true,
    added: microsToCredits(r.added_micros ?? 0),
    ...(typeof r.balance_micros === "number" ? { balance: microsToCredits(r.balance_micros) } : {}),
    order: r.order ?? "",
  };
}

/** Forgets a saved card in the hub (Pulsar /credits/remove_card). */
export async function removeCard(t: CreditsTransport | undefined, card: string): Promise<{ ok: boolean; reason?: string }> {
  if (!card) return { ok: false, reason: "bad_request" };
  if (!t) return { ok: false, reason: "service_unavailable" };
  try {
    const r = await t.call("/credits/remove_card", { card });
    return r.ok ? { ok: true } : { ok: false, reason: r.reason ?? "refused" };
  } catch {
    return { ok: false, reason: "service_unavailable" };
  }
}
