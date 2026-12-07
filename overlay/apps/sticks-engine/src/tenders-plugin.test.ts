import { describe, expect, it } from "vitest";
import { draftFromOpenApi } from "./plugin-builder.js";
import { seedTendersPlugin, tendersGatewayRequest, tendersPluginDocument, TendersProxyError } from "./tenders-plugin.js";

const repoOver = (store: Map<string, any>) => ({ get: async (n: string) => store.get(n), put: async (p: { name: string }) => void store.set(p.name, p) }) as never;

describe("tenders plugin", () => {
  it("only accept and submit are writes, so only they ask the owner", () => {
    const d = draftFromOpenApi("tenders", tendersPluginDocument("https://e.example"));
    expect(d.status).toBe("draft");
    const posts = d.operations.filter((o) => o.method === "POST");
    expect(posts).toHaveLength(2);
    expect(d.operations).toHaveLength(6);
  });

  it("seeds once and keeps an approved copy approved", async () => {
    const store = new Map<string, any>();
    expect(await seedTendersPlugin(repoOver(store), "https://e.example")).toBe(true);
    expect(await seedTendersPlugin(repoOver(store), "https://e.example")).toBe(false);
    store.set("tenders", { name: "tenders", status: "approved", operations: [1] });
    expect(await seedTendersPlugin(repoOver(store), "https://e.example")).toBe(true);
    expect(store.get("tenders").status).toBe("approved");
  });

  it("maps reads to the gateway and passes only kind", () => {
    expect(tendersGatewayRequest("matches", "GET", new URLSearchParams({ kind: "grant", x: "1" }), {})).toEqual({ cmd: "api.sticks.tenders.matches", payload: { kind: "grant" } });
    expect(tendersGatewayRequest("prefs", "GET", new URLSearchParams(), {})).toEqual({ cmd: "api.sticks.tenders.prefs_get", payload: {} });
  });

  it("fixes the answer by the op, never from the Stick", () => {
    expect(tendersGatewayRequest("accept", "POST", new URLSearchParams(), { slug: "t1", answer: "decline" })).toEqual({ cmd: "api.sticks.tenders.answer", payload: { slug: "t1", answer: "accept" } });
    expect(tendersGatewayRequest("skip", "GET", new URLSearchParams({ slug: "t1", answer: "accept", kind: "tender" }), {})).toEqual({ cmd: "api.sticks.tenders.answer", payload: { kind: "tender", slug: "t1", answer: "decline" } });
  });

  it("refuses an accept by GET, prefs_set, bad kind and a missing slug", () => {
    expect(() => tendersGatewayRequest("accept", "GET", new URLSearchParams({ slug: "t1" }), {})).toThrow(TendersProxyError);
    expect(() => tendersGatewayRequest("answer", "POST", new URLSearchParams(), { slug: "t1" })).toThrow(TendersProxyError);
    expect(() => tendersGatewayRequest("prefs_set", "POST", new URLSearchParams(), {})).toThrow(TendersProxyError);
    expect(() => tendersGatewayRequest("matches", "GET", new URLSearchParams({ kind: "loan" }), {})).toThrow(TendersProxyError);
    expect(() => tendersGatewayRequest("skip", "GET", new URLSearchParams(), {})).toThrow(TendersProxyError);
  });

  it("submitted records the portal reference (Ray 2026-12-07)", () => {
    const q = new URLSearchParams({ slug: "dpwi-24", reference: "ETR-123" });
    expect(tendersGatewayRequest("submitted", "GET", q, {})).toEqual({ cmd: "api.sticks.tenders.submitted", payload: { slug: "dpwi-24", reference: "ETR-123" } });
    expect(() => tendersGatewayRequest("submitted", "GET", new URLSearchParams({ slug: "x" }), {})).toThrow(/reference/);
  });
});
