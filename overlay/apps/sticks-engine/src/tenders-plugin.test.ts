import { describe, expect, it } from "vitest";
import { draftFromOpenApi } from "./plugin-builder.js";
import { seedTendersPlugin, tendersGatewayRequest, tendersPluginDocument, TendersProxyError } from "./tenders-plugin.js";

const repoOver = (store: Map<string, any>) => ({ get: async (n: string) => store.get(n), put: async (p: { name: string }) => void store.set(p.name, p) }) as never;

describe("tenders plugin", () => {
  it("tells the Stick never to search for tenders itself (Ray 2026-12-15)", () => {
    const d = tendersPluginDocument("http://engine") as { info: { description: string } };
    expect(d.info.description).toContain("Never search for tenders, grants or opportunities yourself");
    expect(d.info.description).toContain("Tenders and grants in the profile");
    expect(d.info.description).toContain("you already find opportunities for them and show them from time to time when available");
  });
  it("the Stick has no find or answer tools (Ray 2026-12-11): only prefs, submit and submitted; submit asks the owner", () => {
    const d = draftFromOpenApi("tenders", tendersPluginDocument("https://e.example"));
    expect(d.status).toBe("draft");
    expect(d.operations.map((o) => o.operationId).sort()).toEqual(["tenders_prefs", "tenders_submit", "tenders_submitted"]);
    expect(d.operations.filter((o) => o.method === "POST").map((o) => o.operationId)).toEqual(["tenders_submit"]);
  });

  it("seeds once and keeps an approved copy approved", async () => {
    const store = new Map<string, any>();
    expect(await seedTendersPlugin(repoOver(store), "https://e.example")).toBe(true);
    expect(await seedTendersPlugin(repoOver(store), "https://e.example")).toBe(false);
    store.set("tenders", { name: "tenders", status: "approved", operations: [{ operationId: "tenders_matches" }] });
    expect(await seedTendersPlugin(repoOver(store), "https://e.example")).toBe(true);
    expect(store.get("tenders").status).toBe("approved");
  });

  it("maps prefs to the gateway and passes only kind", () => {
    expect(tendersGatewayRequest("prefs", "GET", new URLSearchParams({ kind: "grant", x: "1" }), {})).toEqual({ cmd: "api.sticks.tenders.prefs_get", payload: { kind: "grant" } });
  });

  it("refuses the removed find and answer ops, prefs_set and a bad kind", () => {
    for (const op of ["matches", "accept", "skip", "answer", "prefs_set"]) {
      expect(() => tendersGatewayRequest(op, "GET", new URLSearchParams({ slug: "t1" }), {})).toThrow(TendersProxyError);
    }
    expect(() => tendersGatewayRequest("prefs", "GET", new URLSearchParams({ kind: "loan" }), {})).toThrow(TendersProxyError);
  });

  it("submitted records the portal reference (Ray 2026-12-07)", () => {
    const q = new URLSearchParams({ slug: "dpwi-24", reference: "ETR-123" });
    expect(tendersGatewayRequest("submitted", "GET", q, {})).toEqual({ cmd: "api.sticks.tenders.submitted", payload: { slug: "dpwi-24", reference: "ETR-123" } });
    expect(() => tendersGatewayRequest("submitted", "GET", new URLSearchParams({ slug: "x" }), {})).toThrow(/reference/);
  });
});
