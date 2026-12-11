// Backup mode (Ray 2026-12-11): when all of Anthropic is down, Sticks answer on the Groq backup (patch 0046), which
// is rate-limited and has no vision. While it lasts, work nobody is waiting for waits: routines are held (not
// skipped) and keep-going follow-ups are not started. Chats still get answers. The app shows a one-line notice.
//
// One probe a minute through the gateway (a models list: no tokens spent). Two failures in a row mean down; one
// success means back. Off when the engine has no gateway.

export const PROBE_EVERY_MS = 60_000;

export const claudeStatus = { down: false, since: null as Date | null };

/** Two failures in a row switch it on; one success switches it off. Pure; tested. */
export function nextStatus(prev: { down: boolean; fails: number }, ok: boolean): { down: boolean; fails: number } {
  if (ok) return { down: false, fails: 0 };
  const fails = prev.fails + 1;
  return { down: prev.down || fails >= 2, fails };
}

/** Anthropic is down when the gateway answers 5xx (or 529, or nothing). 401/404 are our own problem, not an outage. */
export function isOutage(status: number | undefined): boolean {
  return status === undefined || status >= 500;
}

export function startClaudeProbe(gatewayBase: string, gatewayKey: () => string, onChange?: (down: boolean) => void): () => void {
  let state = { down: false, fails: 0 };
  const probe = async () => {
    let status: number | undefined;
    try {
      const res = await fetch(`${gatewayBase.replace(/\/+$/, "")}/anthropic/v1/models?limit=1`, {
        headers: { "x-api-key": gatewayKey(), "anthropic-version": "2023-06-01" },
        signal: AbortSignal.timeout(15_000),
      });
      status = res.status;
      await res.body?.cancel();
    } catch {
      status = undefined;
    }
    const next = nextStatus(state, !isOutage(status));
    if (next.down !== state.down) {
      claudeStatus.down = next.down;
      claudeStatus.since = next.down ? new Date() : null;
      onChange?.(next.down);
    }
    state = next;
  };
  const t = setInterval(() => void probe(), PROBE_EVERY_MS);
  t.unref?.();
  void probe();
  return () => clearInterval(t);
}

/** The hub's Error Log row for an outage or a recovery (Ray 2026-12-11: "We must know about the down provider"). */
export function outageReport(down: boolean, site: string): Record<string, unknown> {
  return {
    app: "sticks-engine",
    platform: "server",
    kind: down ? "provider_down" : "provider_up",
    where: "gateway/anthropic", // core #1889 error watch emails the admin for "gateway/" rows
    error_type: down ? "ProviderOutage" : "ProviderRecovered",
    message: down
      ? "Anthropic is down: Sticks moved to the backup models (Groq last); routines and keep-going wait"
      : "Anthropic is back: backup mode off, waiting routines started",
    site,
  };
}

/** Sends it to the hub (best effort; a failed report never stops the engine). */
export async function reportOutage(hubUrl: string | undefined, down: boolean, site: string): Promise<void> {
  const base = hubUrl?.trim().replace(/\/+$/, "");
  if (!base || !/^https?:\/\//.test(base)) return;
  try {
    await fetch(`${base}/api/method/api.errors.report_app`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(outageReport(down, site)),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    // The engine log line still records it.
  }
}
