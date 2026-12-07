import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { pulsarCall, PulsarLinkError, setTenantPulsar, tenantPulsar, validPulsarUrl } from "./pulsar-link.js";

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
});
