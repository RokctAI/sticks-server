// Credits for chat runs (patch 0018): upstream asks `sticksCallObservers` for a model-call observer when it
// resolves a run's model key, and this file answers with one that meters the run through Pulsar.
//   - The first model call of a run reserves a block (RunCredits.start). A refusal throws CreditsRefused, whose
//     message is the friendly text, so the run stops before the model is called; the refusal is remembered.
//   - When the run finishes (runFinishedHooks), its credits are settled; a refused run records the pause with its
//     chat (onCreditsRefused), so the renewal wakes the Stick in the same chat. A run that a person stops has no such
//     finish: settleStopped looks for it every minute.
//   - Near the limit (credits-wrap-up.ts) the run is asked to wrap up once (`steer`, patch 0071), keep-going holds
//     it (`holding`), and at its finish the Stick is recorded as paused so the renewal wakes it from its note.
//   - The hub's own Sticks (Sticks Platforms) have no limit: none of the above, nor the assigned share, applies to them.
//   - At zero, unless the hub lets the tenant run on credit, the engine asks for no more and never adds more to the
//     block than is left, so the run stops before its next model call: between steps, never inside one.
// Calls with no run id (not part of a chat run) pass through unmetered, as before. So does the summary of a long chat
// ("compaction"): it carries an id of its own that is no run's, so no Stick and no business is found for it, and on the
// shared engine Pulsar was never reached and every such summary was refused (found 2026-12-26, agent queue item 956).
// The check of a note that a Stick keeps for itself ("<run>:note-check", patch 0166) is paid from its run's credits. Refused,
// it only leaves that note unsaved: the run goes on. Other checks of a step still carry an id that is no run's, and the
// person is asked (agent queue item 1018).
import type { ModelCallObserver } from "../../../packages/adapter-kit/src/index.ts";
import { creditCapReached, recordRunBot } from "./assigned-credits.js";
import { bigRunMicros, hubAllowsCredit, isHubOrg, orgOfBot, WRAP_UP_NOTE, WRAP_UP_PERCENT_DEFAULT, wrapUpDue } from "./credits-wrap-up.js";
import { CreditsRefused, onCreditsRefused, recordCreditPause, RunCredits, type CreditsTransport, type PausedRun } from "./pulsar-credits.js";
import type { SqlQuery } from "./plugin-draft-store.js";

type Scope = { userId: string; spaceId: string };
type Finished = { runId: string; spaceId: string; threadId: string; botId: string };

/** How often a long run asks again where the credits stand, between extends. */
const RECHECK_MS = 5 * 60_000;
/** A tenant's big run size is read again after this long. */
const SIZE_TTL_MS = 10 * 60_000;
/** Wrap-up marks are kept this long after a run starts, so keep-going (another finish hook) still sees them. */
const MARK_TTL_MS = 6 * 60 * 60_000;

/** NOTE_CHECK_TAIL of upstream's auto-review.ts (patch 0166); a test holds the two together. */
export const NOTE_CHECK = ":note-check";

export type WrapUpOptions = { percent?: number; now?: () => number; isHub?: (org: string | undefined) => Promise<boolean> };

export function creditsRunHook(t: CreditsTransport, query: SqlQuery, botOfRun: (runId: string) => Promise<string | undefined>, opts: WrapUpOptions = {}) {
  const percent = opts.percent ?? WRAP_UP_PERCENT_DEFAULT;
  const now = opts.now ?? Date.now;
  const hubOrg = opts.isHub ?? ((org: string | undefined) => isHubOrg(query, org));
  /** Stick id -> whether it is the hub's; asked once per Stick. */
  const hubStick = new Map<string, Promise<boolean>>();
  const isHubStick = (stickId: string): Promise<boolean> => {
    let hit = hubStick.get(stickId);
    if (!hit) {
      hit = orgOfBot(query, stickId).then(hubOrg, () => false).catch(() => false);
      hubStick.set(stickId, hit);
    }
    return hit;
  };
  const runs = new Map<string, Promise<RunCredits>>();
  const reservations = new Map<string, RunCredits>();
  const refused = new Map<string, { userId: string; error: CreditsRefused }>();
  /** Runs in the wrap-up zone, with when they were marked. */
  const zone = new Map<string, number>();
  /** Runs that were given the wrap-up note. */
  const steered = new Map<string, number>();
  const checkedAt = new Map<string, number>();
  const sizes = new Map<string, { at: number; micros: number | undefined }>();
  const stickOfRun = new Map<string, string>();
  const userOfRun = new Map<string, string>();

  const prune = () => {
    const old = now() - MARK_TTL_MS;
    for (const m of [zone, steered, checkedAt]) for (const [k, at] of m) if (at < old) m.delete(k);
  };

  const bigRun = async (org: string) => {
    const hit = sizes.get(org);
    if (hit && now() - hit.at < SIZE_TTL_MS) return hit.micros;
    const micros = await bigRunMicros(query, org, new Date(now()));
    sizes.set(org, { at: now(), micros });
    return micros;
  };

  /**
   * Where the run's tenant stands: marks the run for wrap-up when due, and answers the balance (micro-dollars) and
   * whether the hub lets the tenant run on credit. Pulsar unreachable: nothing changes and nothing is refused.
   */
  const check = async (runId: string, stickId: string): Promise<{ balance?: number; onCredit: boolean }> => {
    checkedAt.set(runId, now());
    // The hub has no limit: its Pulsar alone decides, as before the wrap-up.
    if (await isHubStick(stickId)) return { onCredit: true };
    const r = await t.call("/credits/balance", { run: runId }).catch(() => undefined);
    if (!r?.ok) return { onCredit: false };
    const onCredit = hubAllowsCredit(r);
    if (onCredit) return { onCredit };
    const org = await orgOfBot(query, stickId).catch(() => undefined);
    const balance = typeof r.balance_micros === "number" ? r.balance_micros : undefined;
    const due = wrapUpDue({ usedPercent: r.used_percent, balanceMicros: balance, bigRunMicros: org ? await bigRun(org).catch(() => undefined) : undefined, percent });
    if (due && !zone.has(runId)) zone.set(runId, now());
    return { ...(balance === undefined ? {} : { balance }), onCredit };
  };

  const credits = (runId: string, userId: string): Promise<RunCredits> => {
    let started = runs.get(runId);
    if (!started) {
      prune();
      started = botOfRun(runId).then(async (stickId) => {
        // An assigned Stick over its share of the plan's credits stops here (assigned-credits.ts).
        if (!(await isHubStick(stickId ?? "")) && (await creditCapReached(query, t, stickId ?? ""))) throw new CreditsRefused("stick_credit_cap");
        const rc = await RunCredits.start(t, query, { runId, stickId: stickId ?? "", userId });
        await recordRunBot(query, runId, stickId ?? "");
        // No wait for Pulsar on the first call: the note comes after the run's tools, by when this has answered.
        void check(runId, stickId ?? "").catch(() => undefined);
        rc.beforeExtend = async () => {
          const at = await check(runId, stickId ?? "");
          if (at.onCredit || at.balance === undefined) return undefined;
          if (at.balance <= 0) throw new CreditsRefused("credits exhausted");
          return at.balance;
        };
        stickOfRun.set(runId, stickId ?? "");
        userOfRun.set(runId, userId);
        return rc;
      });
      runs.set(runId, started);
    }
    return started;
  };
  const observer = (scope: Scope): ModelCallObserver => ({
    async beforeCall(call) {
      if (!call.runId || call.operationKind === "compaction") return "unmetered";
      const noteCheck = call.runId.endsWith(NOTE_CHECK);
      const runId = noteCheck ? call.runId.slice(0, -NOTE_CHECK.length) : call.runId;
      try {
        const rc = await credits(runId, scope.userId);
        const last = checkedAt.get(runId);
        if (last !== undefined && now() - last >= RECHECK_MS) void check(runId, stickOfRun.get(runId) ?? "").catch(() => undefined);
        const id = await rc.beforeCall(call);
        reservations.set(id, rc);
        return id;
      } catch (error) {
        if (error instanceof CreditsRefused && !noteCheck && !refused.has(runId)) refused.set(runId, { userId: scope.userId, error });
        throw error;
      }
    },
    async afterCall(reservationId, usage) {
      const rc = reservations.get(reservationId);
      reservations.delete(reservationId);
      if (rc) await rc.afterCall(reservationId, usage as Parameters<RunCredits["afterCall"]>[1]);
    },
  });

  /** For sticksTurnSteers (patch 0071): the wrap-up note, once per run, once the run is in the zone. */
  const steer = ({ runId }: { runId: string }): string | undefined => {
    if (!zone.has(runId) || steered.has(runId)) return undefined;
    steered.set(runId, now());
    return WRAP_UP_NOTE;
  };

  /** For keep-going: this run ended near the limit, so the Stick is not pushed on. */
  const holding = (runId: string): boolean => zone.has(runId);

  /**
   * Every minute: Stop ends a run without its finish hook, so its credits are settled here, once its last step has been
   * counted. Before, they waited for the engine's next start.
   */
  const settleStopped = async (): Promise<number> => {
    if (!runs.size) return 0;
    const rows = (await query(`SELECT id FROM runs WHERE id = ANY($1) AND status = 'cancelled'`, [[...runs.keys()]])) as Array<{ id: string }>;
    let n = 0;
    for (const { id } of rows) {
      const rc = await runs.get(id)?.catch(() => undefined);
      if (rc?.busy) continue;
      try {
        await rc?.settle();
      } catch {
        continue; // Pulsar is away: again in a minute
      }
      for (const m of [runs, stickOfRun, userOfRun, refused]) m.delete(id);
      if (rc) n += 1;
    }
    return n;
  };

  /** For runFinishedHooks: settles the run, and records the pause when it was refused credits or wrapped up. */
  /** `quiet`: no run of the Stick (stick-help.ts), so a refusal doesn't count as the Stick having stopped. */
  const finished = async (e: Finished, quiet = false): Promise<void> => {
    const started = runs.get(e.runId);
    runs.delete(e.runId);
    stickOfRun.delete(e.runId);
    const userId = userOfRun.get(e.runId);
    userOfRun.delete(e.runId);
    const refusal = refused.get(e.runId);
    refused.delete(e.runId);
    const where = (userId: string): PausedRun => ({ runId: e.runId, threadId: e.threadId, spaceId: e.spaceId, userId });
    if (refusal && !quiet) await onCreditsRefused(query, e.botId, refusal.error, where(refusal.userId));
    const rc = await started?.catch(() => undefined);
    if (!refusal && steered.has(e.runId) && rc && userId) await recordCreditPause(query, e.botId, "credits_wrap_up", where(userId));
    if (rc) await rc.settle();
  };

  return { observer, finished, settleStopped, steer, holding };
}
