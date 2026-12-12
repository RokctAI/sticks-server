// The company's name comes from Pulsar only (Ray, 2026-12-12: "why server don't use one from pulsar?"). The engine's
// organization row needs a name of its own (upstream schema), but that copy was set once at registration and went stale:
// the hub's showed "Sticks" after its company became "Sticks Platforms". The app shows this answer instead; nothing
// is stored. A short in-memory cache keeps the Stick page from asking Pulsar on every open.
import type { SqlQuery } from "./plugin-draft-store.js";
import { pulsarCall, targetForOrg, type PulsarTarget } from "./pulsar-link.js";

const TTL_MS = 5 * 60_000;
const cache = new Map<string, { name: string; at: number }>();

export type CompanyCall = (target: PulsarTarget) => Promise<Record<string, unknown>>;

/** The tenant's company name from its own Pulsar, or "" when Pulsar has none or cannot be reached. */
export async function companyName(query: SqlQuery, org: string, secret: string, call?: CompanyCall, now = Date.now()): Promise<string> {
  const hit = cache.get(org);
  if (hit && now - hit.at < TTL_MS) return hit.name;
  const target = await targetForOrg(query, org);
  if (!target) return "";
  const send: CompanyCall = call ?? ((t) => pulsarCall(t, "/company", secret, {}, 5_000));
  try {
    const answer = await send(target);
    const name = answer.ok === true && typeof answer.name === "string" ? answer.name.trim() : "";
    cache.set(org, { name, at: now });
    return name;
  } catch {
    return hit?.name ?? "";
  }
}

/** For tests. */
export function forgetCompanyNames(): void {
  cache.clear();
}
