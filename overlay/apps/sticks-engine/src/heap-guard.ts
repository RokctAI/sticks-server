// Heap ceiling for the engine (Rakazo #8572, #6204: the api leaked memory on v0.26). Upstream v0.28.0 reduced
// memory growth in long subscriptions and repeated MCP calls, but neither issue is marked fixed and we have not
// measured it on our engine, so the guard stays until the heap log shows flat growth.
// Once a minute it logs the heap, one JSON line, so growth per hour can be read off the journal. When the
// heap in use passes a share of V8's limit, it stops taking new requests, lets running ones finish (up to a
// grace period), then exits so the container restarts before the out-of-memory kill.
import { getHeapStatistics } from "node:v8";
import type { Server } from "node:http";

export const HEAP_SAMPLE_MS = 60_000;
export const HEAP_CEILING_RATIO = 0.85;
export const DRAIN_GRACE_MS = 30_000;

/** True when used heap is at or past the ceiling. Pure; tested. */
export function overCeiling(usedBytes: number, limitBytes: number, ratio = HEAP_CEILING_RATIO): boolean {
  return limitBytes > 0 && usedBytes / limitBytes >= ratio;
}

export function startHeapGuard(server: Server, exit: (code: number) => void = process.exit): () => void {
  let draining = false;
  const timer = setInterval(() => {
    const stats = getHeapStatistics();
    const used = stats.used_heap_size;
    const limit = stats.heap_size_limit;
    const over = overCeiling(used, limit);
    process.stderr.write(`${JSON.stringify({ kind: "heap", at: new Date().toISOString(), usedMb: Math.round(used / 1048576), limitMb: Math.round(limit / 1048576), draining: over || draining })}\n`);
    if (!over || draining) return;
    draining = true;
    server.close(() => exit(0));
    setTimeout(() => exit(0), DRAIN_GRACE_MS).unref();
  }, HEAP_SAMPLE_MS);
  timer.unref();
  return () => clearInterval(timer);
}
