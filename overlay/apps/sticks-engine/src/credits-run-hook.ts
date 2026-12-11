// Credits for chat runs (patch 0018): upstream asks `sticksCallObservers` for a model-call observer when it
// resolves a run's model key, and this file answers with one that meters the run through Pulsar.
//   - The first model call of a run reserves a block (RunCredits.start). A refusal throws CreditsRefused, whose
//     message is the friendly text, so the run stops before the model is called; the refusal is remembered.
//   - When the run finishes (runFinishedHooks), its credits are settled; a refused run records the pause with its
//     chat (onCreditsRefused), so the renewal wakes the Stick in the same chat.
// Calls with no run id (not part of a chat run) pass through unmetered, as before.
import type { ModelCallObserver } from "../../../packages/adapter-kit/src/index.ts";
import { creditCapReached, recordRunBot } from "./assigned-credits.js";
import { CreditsRefused, onCreditsRefused, RunCredits, type CreditsTransport, type PausedRun } from "./pulsar-credits.js";
import type { SqlQuery } from "./plugin-draft-store.js";

type Scope = { userId: string; spaceId: string };
type Finished = { runId: string; spaceId: string; threadId: string; botId: string };

export function creditsRunHook(t: CreditsTransport, query: SqlQuery, botOfRun: (runId: string) => Promise<string | undefined>) {
  const runs = new Map<string, Promise<RunCredits>>();
  const reservations = new Map<string, RunCredits>();
  const refused = new Map<string, { userId: string; error: CreditsRefused }>();

  const credits = (runId: string, userId: string): Promise<RunCredits> => {
    let started = runs.get(runId);
    if (!started) {
      started = botOfRun(runId).then(async (stickId) => {
        // An assigned Stick over its share of the plan's credits stops here (assigned-credits.ts).
        if (await creditCapReached(query, t, stickId ?? "")) throw new CreditsRefused("stick_credit_cap");
        const rc = await RunCredits.start(t, query, { runId, stickId: stickId ?? "", userId });
        await recordRunBot(query, runId, stickId ?? "");
        return rc;
      });
      runs.set(runId, started);
    }
    return started;
  };

  const observer = (scope: Scope): ModelCallObserver => ({
    async beforeCall(call) {
      if (!call.runId) return "unmetered";
      try {
        const rc = await credits(call.runId, scope.userId);
        const id = await rc.beforeCall(call);
        reservations.set(id, rc);
        return id;
      } catch (error) {
        if (error instanceof CreditsRefused && !refused.has(call.runId)) refused.set(call.runId, { userId: scope.userId, error });
        throw error;
      }
    },
    async afterCall(reservationId, usage) {
      const rc = reservations.get(reservationId);
      reservations.delete(reservationId);
      if (rc) await rc.afterCall(reservationId, usage as Parameters<RunCredits["afterCall"]>[1]);
    },
  });

  /** For runFinishedHooks: settles the run, and records the pause when it was refused credits. */
  const finished = async (e: Finished): Promise<void> => {
    const started = runs.get(e.runId);
    runs.delete(e.runId);
    const refusal = refused.get(e.runId);
    refused.delete(e.runId);
    if (refusal) {
      const where: PausedRun = { runId: e.runId, threadId: e.threadId, spaceId: e.spaceId, userId: refusal.userId };
      await onCreditsRefused(query, e.botId, refusal.error, where);
    }
    const rc = await started?.catch(() => undefined);
    if (rc) await rc.settle();
  };

  return { observer, finished };
}
