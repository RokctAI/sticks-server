import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { orgCreditsTransport, pulsarCall, PulsarLinkError, runCreditsTransport, setTenantPulsar, tenantPulsar, validPulsarUrl } from "./pulsar-link.js";
import { siteSignature } from "./pulsar-signing.js";

function db() {
  const rows = new Map<string, string>();
  const q = async (sql: string, p: unknown[] = []): Promise<unknown[]> => {
    if (sql.startsWith("CREATE")) return [];
    if (sql.startsWith("INSERT INTO sticks_tenant_pulsar")) return void rows.set(p[0] as string, p[1] as string), [];
    if (sql.startsWith("SELECT url FROM sticks_tenant_pulsar")) {
      const url = rows.get(p[0] as string);
      return url ? [{ url }] : [];
    }
    throw new Error(`unexpected: ${sql}`);
  };
  return { q, rows };
}

describe("where each tenant's Pulsar listens (shared engine docker)", () => {
  it("accepts only http://host:port", () => {
    expect(validPulsarUrl("http://tenant-07:8001/")).toBe("http://tenant-07:8001");
    for (const bad of ["https://x:1", "http://x", "http://user:pw@x:1", "http://x:1/path", "http://x:99999", 5, ""]) {
      expect(() => validPulsarUrl(bad)).toThrow(PulsarLinkError);
    }
  });

  it("stores, moves and reads a tenant's Pulsar", async () => {
    const { q } = db();
    expect(await tenantPulsar(q, "acme")).toBeUndefined();
    await setTenantPulsar(q, "acme", "http://shared-01:8001");
    await setTenantPulsar(q, "acme", "http://shared-02:8001");
    expect(await tenantPulsar(q, "acme")).toBe("http://shared-02:8001");
  });

  it("calls the tenant's Pulsar over the network with the secret and the tenant's site", async () => {
    let seen: { auth?: string; site?: string; path?: string; body?: string } = {};
    const server = createServer((req: IncomingMessage, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        seen = { auth: req.headers.authorization, site: req.headers["x-sticks-site"] as string, path: req.url, body };
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const port = (server.address() as AddressInfo).port;
      const answer = await pulsarCall({ url: `http://127.0.0.1:${port}`, site: "acme.usesticks.com" }, "/credits/balance", "s3cret", { a: 1 });
      expect(answer).toEqual({ ok: true });
      expect(seen).toEqual({ auth: "Bearer s3cret", site: "acme.usesticks.com", path: "/credits/balance", body: '{"a":1}' });
    } finally {
      server.close();
    }
  });

  it("signs each network call for its site, path and exact body", async () => {
    let signature: string | undefined;
    const server = createServer((req: IncomingMessage, res) => {
      signature = req.headers["x-sticks-signature"] as string | undefined;
      req.resume();
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const port = (server.address() as AddressInfo).port;
      await pulsarCall({ url: `http://127.0.0.1:${port}`, site: "acme.usesticks.com" }, "/credits/balance", "s3cret", { a: 1 });
      const m = /^t=(\d+),n=([0-9a-f]{24}),v1=([0-9a-f]{64})$/.exec(signature ?? "");
      expect(m).not.toBeNull();
      expect(siteSignature("s3cret", "acme.usesticks.com", "/credits/balance", '{"a":1}', Number(m![1]), m![2]!)).toBe(signature);
    } finally {
      server.close();
    }
  });
});

describe("credits reach each tenant's own Pulsar (shared engine)", () => {
  async function twoPulsars() {
    const seen: Array<{ port: number; site?: string; path?: string; body: Record<string, unknown>; auth?: string }> = [];
    const start = () =>
      new Promise<number>((resolve) => {
        const server = createServer((req, res) => {
          let body = "";
          req.on("data", (c) => (body += c));
          req.on("end", () => {
            const port = (server.address() as AddressInfo).port;
            seen.push({ port, site: req.headers["x-sticks-site"] as string, path: req.url, body: JSON.parse(body), auth: req.headers.authorization });
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify({ ok: true, block_micros: 5 }));
          });
        });
        server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
        servers.push(server);
      });
    const servers: ReturnType<typeof createServer>[] = [];
    const a = await start();
    const b = await start();
    return { a, b, seen, close: () => servers.forEach((s) => s.close()) };
  }

  function tenantsDb(urls: Record<string, string>) {
    const runOrg = new Map<string, string>();
    const tenants: Record<string, { tenant: string; site: string }> = { orgA: { tenant: "a", site: "a.usesticks.com" }, orgB: { tenant: "b", site: "b.usesticks.com" } };
    const stickOrg: Record<string, string> = { stickA: "orgA", stickB: "orgB", host: "orgLesson", stray: "orgNone" };
    const q = async (sql: string, p: unknown[] = []): Promise<unknown[]> => {
      // The tenant table's own setup (tenants.ts ensureTenantsTable).
      if (sql.startsWith("CREATE") || sql.startsWith("ALTER") || sql.startsWith("DO ") || sql.startsWith("UPDATE sticks_tenants SET user_prefix")) return [];
      if (sql.startsWith("SELECT c.key FROM sticks_caller_sites")) return p[0] === "b.usesticks.com" ? [{ key: "sck_b" }] : [];
      if (sql.includes("FROM sticks_lesson_runs")) return p[0] === "orgLesson" ? [{ org: "orgA" }] : [];
      if (sql.startsWith("SELECT p.url, t.site")) {
        const t = tenants[p[0] as string];
        return t && urls[t.tenant] ? [{ url: urls[t.tenant], site: t.site }] : [];
      }
      if (sql.startsWith(`SELECT s."organizationId"`)) return stickOrg[p[0] as string] ? [{ org: stickOrg[p[0] as string] }] : [];
      if (sql.startsWith("INSERT INTO sticks_credit_run_org")) return void runOrg.set(p[0] as string, p[1] as string), [];
      if (sql.startsWith("SELECT org FROM sticks_credit_run_org")) return runOrg.has(p[0] as string) ? [{ org: runOrg.get(p[0] as string) }] : [];
      if (sql.startsWith("DELETE FROM sticks_credit_run_org")) return void runOrg.delete(p[0] as string), [];
      throw new Error(`unexpected: ${sql}`);
    };
    return { q, runOrg };
  }

  it("reserve, extend and settle of a run go to the Stick's tenant, with its site", async () => {
    const p = await twoPulsars();
    try {
      const { q, runOrg } = tenantsDb({ a: `http://127.0.0.1:${p.a}`, b: `http://127.0.0.1:${p.b}` });
      const t = runCreditsTransport(q, "s3cret");
      expect((await t.call("/credits/reserve", { run: "r1", stick: "stickB", user: "u" })).ok).toBe(true);
      await t.call("/credits/extend", { run: "r1" });
      await t.call("/credits/settle", { run: "r1", used_micros: 1 });
      expect(p.seen.map((s) => [s.port, s.site, s.path])).toEqual([
        [p.b, "b.usesticks.com", "/credits/reserve"],
        [p.b, "b.usesticks.com", "/credits/extend"],
        [p.b, "b.usesticks.com", "/credits/settle"],
      ]);
      expect(runOrg.size).toBe(0);
      // b's docker has its own caller key: the engine sends it, never the engine secret
      expect(new Set(p.seen.map((s) => s.auth))).toEqual(new Set(["Bearer sck_b"]));
    } finally {
      p.close();
    }
  });

  it("app calls go to the signed-in person's tenant; no Pulsar and no socket is service_unavailable", async () => {
    const p = await twoPulsars();
    try {
      const { q } = tenantsDb({ a: `http://127.0.0.1:${p.a}` });
      await orgCreditsTransport(q, "s3cret", "orgA").call("/credits/balance", {});
      expect(p.seen[0]).toMatchObject({ port: p.a, site: "a.usesticks.com" });
      expect(await orgCreditsTransport(q, "s3cret", "orgB").call("/credits/balance", {})).toEqual({ ok: false, reason: "service_unavailable" });
    } finally {
      p.close();
    }
  });

  it("a lesson host's run is paid by the school's tenant; a run with no tenant is refused, never free", async () => {
    const p = await twoPulsars();
    try {
      const { q } = tenantsDb({ a: `http://127.0.0.1:${p.a}`, b: `http://127.0.0.1:${p.b}` });
      const t = runCreditsTransport(q, "s3cret");
      expect((await t.call("/credits/reserve", { run: "r2", stick: "host", user: "u" })).ok).toBe(true);
      expect(p.seen[0]).toMatchObject({ port: p.a, site: "a.usesticks.com" });
      expect(await t.call("/credits/reserve", { run: "r3", stick: "stray", user: "u" })).toEqual({ ok: false, reason: "service_unavailable" });
      expect(p.seen).toHaveLength(1);
    } finally {
      p.close();
    }
  });
});

describe("Pulsar web calls and memory per tenant", () => {
  it("finds a site's Pulsar web origin on its docker's host", async () => {
    const q = async (sql: string, p: unknown[] = []): Promise<unknown[]> => {
      if (sql.startsWith("CREATE")) return [];
      return p[0] === "a.usesticks.com" ? [{ url: "http://tenant-a:8001" }] : [];
    };
    const { siteWebOrigin } = await import("./pulsar-link.js");
    expect(await siteWebOrigin(q, "a.usesticks.com")).toBe("http://tenant-a:8000");
    expect(await siteWebOrigin(q, "x.usesticks.com")).toBeUndefined();
  });

  it("refuses an Engram write when the chat's tenant has no Pulsar and there is no socket", async () => {
    const q = async (sql: string): Promise<unknown[]> => (sql.startsWith("SELECT s.\"organizationId\" AS org, t.tenant") ? [{ org: "orgX", tenant: null, round: 0, summarised: true }] : []);
    const { tenantEngram } = await import("./pulsar-link.js");
    await expect(tenantEngram(q, "s").remember({ chatId: "c", day: "2026-12-07", facts: "f" })).rejects.toThrow(/no Pulsar/);
  });

  it("writes nothing of a chat that was deleted or emptied while it was being summarised", async () => {
    const { tenantEngram } = await import("./pulsar-link.js");
    for (const found of [[], [{ org: "orgA", tenant: "a", round: 3, summarised: false }]]) {
      const q = async (sql: string): Promise<unknown[]> => (sql.startsWith("SELECT s.\"organizationId\" AS org, t.tenant") ? found : []);
      await expect(tenantEngram(q, "s", { socketPath: "/nowhere.sock", tenant: "a" }).remember({ chatId: "c", day: "2026-12-07", facts: "f" })).rejects.toThrow(/deleted or emptied/);
    }
  });
});
