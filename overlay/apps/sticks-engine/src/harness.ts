// Small-model harness (Ray 2026-12-11, agent #1136): Sticks run on Haiku, and the harness carries what a small model
// is bad at, so a bigger model is needed less and less. Three parts live here:
//  1. Fix-it errors with a capped retry. Pulsar (core #1892) answers a bad record call with 417 and
//     {error: {type: "validation", field, fix, allowed, closest}}. The proxy hands that to the model with how many
//     tries are left; after MAX_FIX_TRIES on the same call (more on a big model's profile, model-profile.ts) the
//     Stick is told to stop and ask a person.
//  2. "Done" means Pulsar confirmed it. Pulsar re-reads a saved record and answers verified {ok, mismatches}. A write
//     whose saved values differ from what was sent is answered as not done (409), so the model cannot report it done.
//  3. Every Auto model choice and every harness failure is written to sticks_harness_events with its reason, so the
//     switch can be measured per role and retired role by role. Escalation on failure runs in shadow first: the
//     event is written as would_escalate, and nothing switches model yet.
import type { SqlQuery } from "./plugin-draft-store.js";
import { STUCK_CARD_TELL } from "./stuck-cards.js";

/** Fix-it tries on the small profile; model-profile.ts gives each model its own. */
export const MAX_FIX_TRIES = 2;
const TRY_WINDOW_MS = 30 * 60 * 1000;

export const HARNESS_EVENTS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_harness_events (
  id BIGSERIAL PRIMARY KEY,
  at TIMESTAMPTZ NOT NULL DEFAULT now(),
  kind TEXT NOT NULL,
  stick TEXT NOT NULL DEFAULT '',
  thread TEXT NOT NULL DEFAULT '',
  run TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT '',
  tool TEXT NOT NULL DEFAULT '',
  family TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  advisor_model TEXT,
  shadow BOOLEAN NOT NULL DEFAULT false,
  detail JSONB NOT NULL DEFAULT '{}'::jsonb
)`;

/** route: Auto picked a model before the run (a prediction). tool_failure: Pulsar refused the input.
 *  unverified_write: Pulsar saved something other than what was sent. would_escalate: the harness gave up on the
 *  small model (shadow: no switch happens yet). big_job: a call fans out past the job threshold (tool facts).
 *  number_guard: a reply held figures not from the calculator, and the Stick was asked to redo them.
 *  second_look: a risky step (cannot be undone, moves money) was checked against the request; detail.verdict says
 *  how it went (second-look.ts). think_harder: the model call after a hard step got more thinking (shadow: it could
 *  not, because the model does not think or already thinks that hard). unchecked_end: a run ended with a change no
 *  check followed (checked-before-done.ts, queue item 88); tool names the tools that made the change. draft_check: a
 *  reply was sent back before the person had it, to be written again (plain-answer.ts). own_correction: a Stick changed its answer after it was sent, without a check
 *  asking for it. How draft_check, number_guard and own_correction ended stands in their detail (corrections.ts). */
export type HarnessKind = "route" | "tool_failure" | "unverified_write" | "would_escalate" | "big_job" | "number_guard" | "second_look" | "think_harder" | "unchecked_end" | "draft_check" | "own_correction";

export type HarnessEvent = {
  kind: HarnessKind;
  stick?: string;
  thread?: string;
  run?: string;
  role?: string;
  tool?: string;
  family?: string;
  reason?: string;
  /** Filled from the run's usage once the advisor tool lands (thread "Use Anthropic's batch and advisor tools"). */
  advisorModel?: string | null;
  shadow?: boolean;
  detail?: Record<string, unknown>;
};

export async function recordHarnessEvent(sql: SqlQuery, e: HarnessEvent): Promise<void> {
  await sql(
    `INSERT INTO sticks_harness_events (kind, stick, thread, run, role, tool, family, reason, advisor_model, shadow, detail)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      e.kind, e.stick ?? "", e.thread ?? "", e.run ?? "", e.role ?? "", e.tool ?? "", e.family ?? "",
      (e.reason ?? "").slice(0, 500), e.advisorModel ?? null, e.shadow ?? false, JSON.stringify(e.detail ?? {}),
    ],
  );
}

/** Never lets a logging failure break a Stick's call. */
export function safeRecorder(sql: SqlQuery, log: (msg: string, f: Record<string, unknown>) => void = () => {}) {
  return (e: HarnessEvent) => recordHarnessEvent(sql, e).catch((error) => log("harness event not written", { kind: e.kind, error: String(error) }));
}

/** Escalation rate per role over the last `days`: routed-up share (prediction) beside real failures. */
export const ESCALATION_RATE_SQL = `SELECT role,
  count(*) FILTER (WHERE kind = 'route') AS routes,
  count(*) FILTER (WHERE kind = 'route' AND family <> $2) AS routed_up,
  count(*) FILTER (WHERE kind = 'would_escalate') AS would_escalate,
  count(*) FILTER (WHERE kind = 'unverified_write') AS unverified_writes,
  count(*) FILTER (WHERE kind = 'tool_failure') AS tool_failures
FROM sticks_harness_events WHERE at > now() - ($1 || ' days')::interval GROUP BY role ORDER BY role`;

type Tries = { count: number; first: number };

/** Counts fix-it tries per Stick, chat and call. Bounded; old entries fall out of the window. */
export class FixTries {
  private map = new Map<string, Tries>();
  constructor(private now: () => number = Date.now, private max = 2000) {}

  key(stick: string, thread: string, tool: string): string {
    return `${stick}\u0000${thread}\u0000${tool}`;
  }

  /** One more refused try; returns how many have been made in the window. */
  fail(key: string): number {
    const t = this.now();
    const cur = this.map.get(key);
    const next = cur && t - cur.first < TRY_WINDOW_MS ? { count: cur.count + 1, first: cur.first } : { count: 1, first: t };
    this.map.delete(key);
    this.map.set(key, next);
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value as string);
    return next.count;
  }

  clear(key: string): void {
    this.map.delete(key);
  }
}

export type PulsarValidation = {
  type: "validation";
  kind?: string;
  field?: string;
  message?: string;
  fix?: string;
  allowed?: unknown[];
  closest?: unknown[];
};

export function validationIn(body: unknown): PulsarValidation | undefined {
  const err = (body as { error?: unknown } | null)?.error;
  return err && typeof err === "object" && (err as { type?: unknown }).type === "validation" ? (err as PulsarValidation) : undefined;
}

/**
 * Added to a refused Pulsar call (Ray, 2026-12-13): a Stick whose reads were all refused answered only "I couldn't
 * read you", which reads as if the person's own message was not understood.
 */
export const STUCK_TELL =
  "If this stops you, tell the person in plain words what you tried and what was refused, and what they can do. Never answer only that you could not read them or their business.";

/** The order to stop: tell the person, or, once the engine posted the "I'm stuck" card (stuck-cards.ts), only end the turn. */
function stopTell(cardUp: boolean): string {
  return cardUp ? STUCK_CARD_TELL : "Stop trying. Tell the person you are stuck, what you tried, and what you need from them.";
}

/** Fix-it tries left after `tries` refused calls on a profile allowing `maxTries`. */
export function triesLeft(tries: number, maxTries: number = MAX_FIX_TRIES): number {
  return Math.max(0, maxTries + 1 - tries);
}

/** What the model sees after a refused call: Pulsar's fix plus the tries left, or the order to stop and ask.
 *  `maxTries` is the model profile's fix-it tries; `cardUp` says the stuck card is already in the chat. */
export function fixItReply(v: PulsarValidation, tries: number, maxTries: number = MAX_FIX_TRIES, cardUp = false): { status: number; body: Record<string, unknown> } {
  const left = triesLeft(tries, maxTries);
  if (left === 0) {
    return {
      status: 422,
      body: {
        error: `Pulsar refused this ${tries} times (${v.fix ?? v.message ?? "invalid input"}). ${stopTell(cardUp)}`,
        validation: v,
        tries_left: 0,
      },
    };
  }
  return {
    status: 422,
    body: { error: v.fix ?? v.message ?? "Pulsar refused the input", validation: v, tries_left: left, next: "Fix the call as the error says and try again." },
  };
}

export type Verified = { ok: boolean; mismatches?: { field: string; sent: unknown; saved: unknown }[] };

export function verifiedIn(body: unknown): Verified | undefined {
  const v = (body as { verified?: unknown } | null)?.verified;
  return v && typeof v === "object" && typeof (v as Verified).ok === "boolean" ? (v as Verified) : undefined;
}

/** A saved write Pulsar did not confirm: answered as not done, with what differs. Past the profile's fix-it tries
 *  (`stop`), the Stick is told to stop, as after a refused call. */
export function unverifiedReply(body: Record<string, unknown>, v: Verified, stop?: { tries: number; cardUp: boolean }): { status: number; body: Record<string, unknown> } {
  const list = (v.mismatches ?? []).map((m) => `${m.field}: sent ${JSON.stringify(m.sent)}, saved ${JSON.stringify(m.saved)}`).join("; ");
  const next = stop
    ? `Pulsar saved this differently ${stop.tries} times. ${stopTell(stop.cardUp)}`
    : "Check the record and fix it, or tell the person why it cannot be fixed.";
  return {
    status: 409,
    body: {
      error: `Saved, but Pulsar holds different values (${list || "not confirmed"}). This is NOT done. ${next}`,
      data: body.data,
      verified: v,
    },
  };
}
