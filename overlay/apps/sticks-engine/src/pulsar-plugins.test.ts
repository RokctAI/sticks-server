import { describe, expect, it } from "vitest";
import { draftFromOpenApi } from "./plugin-builder.js";
import { areaPluginDocument, documentAnswer, MAX_DOCUMENT_BYTES, pulsarRequest, PulsarProxyError, withDocument } from "./pulsar-plugins.js";

describe("Pulsar plugins", () => {
  it("makes one plugin per area with reads free and writes asking", () => {
    const d = draftFromOpenApi("pulsar-crm", areaPluginDocument("crm", "https://e.example"));
    expect(d.status).toBe("draft");
    expect(d.operations.map((o) => o.method).sort()).toEqual(["GET", "GET", "POST", "POST", "POST"]);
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
    const body = pulsarRequest("documents", "parse", new URLSearchParams(), { type: "receipt", file_base64: file, kind: "pdf" }).body as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["cmd", "payload"]);
    expect(body.payload).toEqual({ type: "receipt", file_base64: file, kind: "pdf" });
    const result = pulsarRequest("documents", "result", new URLSearchParams(), { read_id: "b".repeat(32) }).body as Record<string, unknown>;
    expect(Object.keys(result).sort()).toEqual(["cmd", "payload"]);
  });

  it("puts the file itself in place of its path, and goes by what it holds, not by its name", async () => {
    const files: Record<string, Buffer> = {
      "attachments/a.pdf": Buffer.from("%PDF-1.7 a receipt"),
      "attachments/b.pdf": Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]),
      "attachments/c.pdf": Buffer.from("PK a price list"),
      "big.pdf": Buffer.concat([Buffer.from("%PDF-1.7"), Buffer.alloc(MAX_DOCUMENT_BYTES)]),
    };
    const read = async (path: string) => {
      if (!files[path]) throw new Error("no such file");
      return files[path];
    };
    const base64 = (path: string) => files[path]!.toString("base64");
    expect(await withDocument({ type: "receipt", file: " attachments/a.pdf ", kind: "image", file_base64: "x" }, read)).toEqual({ type: "receipt", file_base64: base64("attachments/a.pdf"), kind: "pdf" });
    expect(await withDocument({ type: "receipt", file: "attachments/b.pdf" }, read)).toEqual({ type: "receipt", file_base64: base64("attachments/b.pdf"), kind: "image" });
    expect(await withDocument({ type: "invoice", text: "Total R 10" }, read)).toEqual({ type: "invoice", text: "Total R 10" });
    for (const [body, why] of [
      [{ file: "attachments/c.pdf" }, "Only a PDF or a photo"],
      [{ file: "attachments/none.pdf" }, "There is no file attachments/none.pdf"],
      [{ file: "../other/attachments/a.pdf" }, "not a file on your computer"],
      [{ file: "big.pdf" }, "over 15 MB"],
      [{ file_base64: base64("attachments/a.pdf") }, "Say which file"],
      [{}, "Say which file"],
    ] as const) await expect(withDocument({ type: "receipt", ...body }, read)).rejects.toThrow(why);
  });

  it("a long statement comes in pieces that fit in one answer, and no row is lost or said twice", () => {
    const rows = Array.from({ length: 300 }, (_, i) => ({ date: "2026-11-03", description: `POS PURCHASE SHOP ${i} MUSINA`, amount: -100 - i, balance: 50_000 - i }));
    const read = { type: "statement", ok: true, error: null, fields: [{ key: "bank", label: "Bank", value: "Made-up Bank" }], rows, record: { authenticity: "original", file_name: null, parsed: { transactions: rows, mismatches: 0 } } };
    const got: unknown[] = [];
    let start: number | undefined = 0;
    for (let turn = 0; start !== undefined; turn++) {
      expect(turn).toBeLessThan(20);
      const piece = documentAnswer(read, String(start)) as { rows: unknown[]; rows_in_all: number; read_on_from_row?: number };
      expect(JSON.stringify(piece).length).toBeLessThan(11_000);
      expect(piece).toMatchObject({ type: "statement", fields: read.fields, authenticity: "original", mismatches: 0, rows_in_all: 300 });
      expect(piece).not.toHaveProperty("record");
      got.push(...piece.rows);
      start = piece.read_on_from_row;
    }
    expect(got).toEqual(rows);
    // A photo that waited: the same, inside its result. Anything else goes on as it is.
    expect(documentAnswer({ read_id: "x", status: "done", result: read }, 299)).toMatchObject({ status: "done", result: { rows: [rows[299]], rows_in_all: 300 } });
    for (const other of [{ read_id: "x", status: "queued" }, [{ type: "receipt" }], null, "no"]) expect(documentAnswer(other, 0)).toEqual(other);
  });

  it("refuses unknown types and operations", () => {
    expect(() => pulsarRequest("documents", "parse", new URLSearchParams(), { type: "payslip" })).toThrow(PulsarProxyError);
    expect(() => pulsarRequest("documents", "delete", new URLSearchParams(), {})).toThrow(PulsarProxyError);
  });
});
