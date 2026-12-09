import { describe, expect, it } from "vitest";
import { authorizeCaller, CallerKeyError, callerOfKey, callerScope, mintCaller, rebindSite, siteKey } from "./caller-keys.js";
import { bearerMatches } from "./idle.js";

function db() {
  const callers = new Map<string, { key_hash: string; key: string }>();
  const sites = new Map<string, string>();
  const q = async (sql: string, p: unknown[] = []): Promise<unknown[]> => {
    if (sql.startsWith("CREATE")) return [];
    if (sql.startsWith("INSERT INTO sticks_callers")) return void callers.set(p[0] as string, { key_hash: p[1] as string, key: p[2] as string }), [];
    if (sql.startsWith("SELECT name FROM sticks_callers WHERE key_hash")) return [...callers].filter(([, c]) => c.key_hash === p[0]).map(([name]) => ({ name }));
    if (sql.startsWith("SELECT 1 FROM sticks_callers WHERE name")) return callers.has(p[0] as string) ? [{}] : [];
    if (sql.startsWith("SELECT caller FROM sticks_caller_sites")) return sites.has(p[0] as string) ? [{ caller: sites.get(p[0] as string) }] : [];
    if (sql.startsWith("INSERT INTO sticks_caller_sites")) {
      if (!sites.has(p[0] as string) || sql.includes("DO UPDATE")) sites.set(p[0] as string, p[1] as string);
      return [];
    }
    if (sql.startsWith("SELECT c.key FROM sticks_caller_sites")) {
      const c = callers.get(sites.get(p[0] as string) ?? "");
      return c ? [{ key: c.key }] : [];
    }
    throw new Error(`unexpected: ${sql}`);
  };
  return { q, sites };
}
const req = (method: string, path: string, body: Record<string, unknown> = {}, query: Record<string, string> = {}) => ({ method, path, body, query: (k: string) => query[k] });

describe("caller keys for tenant dockers (shared engine)", () => {
  it("a docker's key registers its own sites and may not touch another docker's site", async () => {
    const { q } = db();
    const a = await mintCaller(q, "docker-a");
    const b = await mintCaller(q, "docker-b");
    expect(await callerOfKey(q, a)).toBe("docker-a");
    expect(await callerOfKey(q, "sck_nope")).toBeUndefined();
    const stick = async () => "a.usesticks.com";
    await authorizeCaller(q, "docker-a", req("POST", "/internal/tenants", { site: "a.usesticks.com" }), stick);
    await authorizeCaller(q, "docker-a", req("POST", "/internal/credits/renewed", { site: "a.usesticks.com" }), stick);
    await authorizeCaller(q, "docker-a", req("POST", "/internal/sticks/s1/pulsar-token"), stick);
    for (const r of [
      req("POST", "/internal/tenants", { site: "a.usesticks.com" }),
      req("POST", "/internal/features", { site: "a.usesticks.com" }),
      req("GET", "/internal/features", {}, { site: "a.usesticks.com" }),
      req("POST", "/internal/sticks/s1/pulsar-token"),
    ]) {
      await expect(authorizeCaller(q, "docker-b", r, stick)).rejects.toThrow(CallerKeyError);
    }
    expect(await siteKey(q, "a.usesticks.com")).toBe(a);
    expect(b).not.toBe(a);
  });

  it("refuses every route a tenant's Pulsar does not need, and a call with no site", async () => {
    const { q } = db();
    await mintCaller(q, "docker-a");
    const none = async () => undefined;
    for (const r of [req("POST", "/internal/callers", { name: "x" }), req("POST", "/internal/settings"), req("POST", "/internal/catalog"), req("POST", "/internal/onboarding/sessions"), req("POST", "/internal/tenants/move", { site: "a" }), req("POST", "/internal/credits/renewed")]) {
      await expect(authorizeCaller(q, "docker-a", r, none)).rejects.toThrow(CallerKeyError);
    }
  });

  it("a move rebinds the site to the new docker's key", async () => {
    const { q, sites } = db();
    await mintCaller(q, "docker-a");
    const b = await mintCaller(q, "docker-b");
    await authorizeCaller(q, "docker-a", req("POST", "/internal/tenants", { site: "a.usesticks.com" }), async () => undefined);
    await rebindSite(q, "docker-b", "a.usesticks.com");
    expect(sites.get("a.usesticks.com")).toBe("docker-b");
    expect(await siteKey(q, "a.usesticks.com")).toBe(b);
    await expect(rebindSite(q, "ghost", "a.usesticks.com")).rejects.toThrow(/unknown caller/);
  });

  it("the engine's bearer check accepts a caller key only inside its checked request", async () => {
    const h = "Bearer sck_abc";
    expect(bearerMatches(h, "engine-secret")).toBe(false);
    expect(callerScope.run({ bearer: h }, () => bearerMatches(h, "engine-secret"))).toBe(true);
    expect(callerScope.run({ bearer: h }, () => bearerMatches("Bearer sck_other", "engine-secret"))).toBe(false);
  });
});
