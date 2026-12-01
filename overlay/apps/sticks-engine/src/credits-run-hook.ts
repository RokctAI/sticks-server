// Credits for chat runs (patch 0018): upstream asks `sticksCallObservers` for a model-call observer when it
// resolves a run's model key, and this file answers with one that meters the run through Pulsar.
//   - The first model call of a run reserves a block (RunCredits.start). A refusal throws CreditsRefused, whose
//     message is the friendly text, so the run stops before the model is called; the refusal is remembered.
//   - When the run finishes (runFinishedHooks), its credits are settled; a refused run records the pause with its
//     chat (onCreditsRefused), so the renewal wakes the Stick in the same chat.
// Calls with no run id (not part of a chat run) pass through unmetered, as before.
import type { ModelCallObserver } from "../../../packages/adapter-kit/src/index.ts";
import { sticksRunErrors } from "../../../packages/core/src/runs/run-error.ts";
import { CreditsRefused, FRIENDLY_CREDITS_MESSAGES, onCreditsRefused, RunCredits, type CreditsTransport, type PausedRun } from "./pulsar-credits.js";
import type { SqlQuery } from "./plugin-draft-store.js";

type Scope = { userId: string; spaceId: string };
type Finished = { runId: string; spaceId: string; threadId: string; botId: string };

/** A run that stops for credits shows the friendly text as its summary, not "The model provider returned an error." */
export function registerFriendlyRunErrors(): void {
  for (const text of FRIENDLY_CREDITS_MESSAGES) sticksRunErrors.add(text);
}

export function creditsRunHook(t: CreditsTransport, query: SqlQuery, botOfRun: (runId: string) => Promise<string | undefined>) {
  registerFriendlyRunErrors();
  const runs = new Map<string, Promise<RunCredits>>();
  const reservations = new Map<string, RunCredits>();
  const refused = new Map<string, { userId: string; error: CreditsRefused }>();

  const credits = (runId: string, userId: string): Promise<RunCredits> => {
    let started = runs.get(runId);
    if (!started) {
      started = botOfRun(runId).then((stickId) => RunCredits.start(t, query, { runId, stickId: stickId ?? "", userId }));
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
