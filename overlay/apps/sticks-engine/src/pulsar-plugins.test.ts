import { describe, expect, it } from "vitest";
import { draftFromOpenApi } from "./plugin-builder.js";
import { areaPluginDocument, pulsarRequest, seedPulsarPlugins, PulsarProxyError, TESTED_AREAS } from "./pulsar-plugins.js";

describe("Pulsar plugins", () => {
  it("makes one plugin per area with reads free and writes asking", () => {
    const d = draftFromOpenApi("pulsar-crm", areaPluginDocument("crm", "https://e.example"));
    expect(d.status).toBe("draft");
    expect(d.operations.map((o) => o.method).sort()).toEqual(["GET", "GET", "POST", "POST", "POST"]);
  });

  it("seeds only areas whose live check passed, once, as drafts", async () => {
    const store = new Map<string, unknown>();
    const repo = { get: async (n: string) => store.get(n) as never, put: async (p: { name: string }) => void store.set(p.name, p) } as never;
    expect(await seedPulsarPlugins(repo, "https://e.example")).toHaveLength(TESTED_AREAS.length);
    expect(await seedPulsarPlugins(repo, "https://e.example")).toHaveLength(0);
  });

  it("maps calls to Pulsar and refuses record types outside the area", () => {
    expect(pulsarRequest("crm", "get", new URLSearchParams({ doctype: "Lead", name: "L 1" }), {}).path).toBe("/api/resource/Lead/L%201");
    expect(pulsarRequest("crm", "update", new URLSearchParams(), { doctype: "Contact", name: "C1", fields: { a: 1 } })).toEqual({ method: "PUT", path: "/api/resource/Contact/C1", body: { a: 1 } });
    expect(pulsarRequest("crm", "find", new URLSearchParams({ doctype: "Lead", limit: "500" }), {}).path).toContain("limit_page_length=100");
    expect(() => pulsarRequest("crm", "get", new URLSearchParams({ doctype: "Salary Slip", name: "x" }), {})).toThrow(PulsarProxyError);
    expect(() => pulsarRequest("crm", "find", new URLSearchParams({ doctype: "Lead", filters: "{bad" }), {})).toThrow("JSON");
  });
});

describe("Document reader plugin", () => {
  it("builds a plugin with the two tools", () => {
    const draft = draftFromOpenApi("pulsar-documents", areaPluginDocument("documents", "https://e.example"));
    expect(JSON.stringify(draft)).toContain("documents_parse");
    expect(JSON.stringify(draft)).toContain("documents_types");
  });

  it("calls the one gateway with the parse cmd", () => {
    const r = pulsarRequest("documents", "parse", new URLSearchParams(), { type: "statement", text: "invented", extra: "dropped" });
    expect(r).toEqual({ method: "POST", path: "/api/v1/method/rokct.platform.api", body: { cmd: "api.documents.parse", payload: { type: "statement", text: "invented" } } });
    expect(pulsarRequest("documents", "types", new URLSearchParams(), {}).body).toEqual({ cmd: "api.documents.parser_types", payload: {} });
  });

  it("fetches a queued photo read by its read_id", () => {
    const id = "a".repeat(32);
    expect(pulsarRequest("documents", "result", new URLSearchParams({ read_id: id }), {})).toEqual({ method: "POST", path: "/api/v1/method/rokct.platform.api", body: { cmd: "api.documents.parse_result", payload: { read_id: id } } });
    expect(() => pulsarRequest("documents", "result", new URLSearchParams({ read_id: "../x" }), {})).toThrow(PulsarProxyError);
  });

  it("puts every field inside payload, the only part of the body the gateway passes to the cmd", () => {
    const file = Buffer.from("%PDF-1.4 invented").toString("base64");
    const body = pulsarRequest("documents", "parse", new URLSearchParams(), { type: "receipt", file_base64: file, kind: "pdf", file_name: "till.pdf" }).body as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["cmd", "payload"]);
    expect(body.payload).toEqual({ type: "receipt", file_base64: file, kind: "pdf", file_name: "till.pdf" });
    const result = pulsarRequest("documents", "result", new URLSearchParams(), { read_id: "b".repeat(32) }).body as Record<string, unknown>;
    expect(Object.keys(result).sort()).toEqual(["cmd", "payload"]);
  });

  it("refuses unknown types and operations", () => {
    expect(() => pulsarRequest("documents", "parse", new URLSearchParams(), { type: "payslip" })).toThrow(PulsarProxyError);
    expect(() => pulsarRequest("documents", "delete", new URLSearchParams(), {})).toThrow(PulsarProxyError);
  });
});
