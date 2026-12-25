import { describe, expect, it } from "vitest";
import { draftFromOpenApi } from "./plugin-builder.js";
import { attachmentPaths, emailGatewayRequest, emailPluginDocument, EmailProxyError, loadAttachments, MAX_ATTACHMENT_BYTES, seedEmailPlugin } from "./email-plugin.js";

describe("email plugin", () => {
  it("reads run free and send asks", () => {
    const d = draftFromOpenApi("email", emailPluginDocument("https://e.example"));
    expect(d.status).toBe("draft");
    expect(d.operations.map((o) => o.method).sort()).toEqual(["GET", "GET", "GET", "GET", "GET", "GET", "POST", "POST", "POST", "POST"]);
  });

  it("seeds once as a draft", async () => {
    const store = new Map<string, unknown>();
    const repo = { get: async (n: string) => store.get(n) as never, put: async (p: { name: string }) => void store.set(p.name, p) } as never;
    expect(await seedEmailPlugin(repo, "https://e.example")).toBe(true);
    expect(await seedEmailPlugin(repo, "https://e.example")).toBe(false);
  });

  it("refreshes an older stored copy and keeps it approved", async () => {
    const store = new Map<string, { name: string; status: string; operations: unknown[] }>();
    store.set("email", { name: "email", status: "approved", operations: [1, 2, 3] });
    const repo = { get: async (n: string) => store.get(n) as never, put: async (p: { name: string }) => void store.set(p.name, p as never) } as never;
    expect(await seedEmailPlugin(repo, "https://e.example")).toBe(true);
    expect(store.get("email")!.status).toBe("approved");
    expect(store.get("email")!.operations).toHaveLength(10);
    expect(await seedEmailPlugin(repo, "https://e.example")).toBe(false);
  });

  it("move and unsubscribe are writes", () => {
    expect(emailGatewayRequest("move", "POST", new URLSearchParams(), { uids: ["1"], to_folder: "Archive", x: 1 })).toEqual({ cmd: "api.connectors.email.move", payload: { uids: ["1"], to_folder: "Archive" } });
    expect(() => emailGatewayRequest("unsubscribe", "GET", new URLSearchParams({ uid: "1" }), {})).toThrow(EmailProxyError);
  });

  it("maps to the one gateway cmd and passes only known fields", () => {
    expect(emailGatewayRequest("search", "GET", new URLSearchParams({ query: "invoice", password: "x" }), {})).toEqual({ cmd: "api.connectors.email.search", payload: { query: "invoice" } });
    expect(emailGatewayRequest("send", "POST", new URLSearchParams(), { to: "a@b.co", subject: "Hi", body: "B", email_address: "x" }).payload).toEqual({ to: "a@b.co", subject: "Hi", body: "B" });
  });

  it("refuses connect, disconnect and a send by GET", () => {
    expect(() => emailGatewayRequest("connect", "POST", new URLSearchParams(), {})).toThrow(EmailProxyError);
    expect(() => emailGatewayRequest("disconnect", "POST", new URLSearchParams(), {})).toThrow(EmailProxyError);
    expect(() => emailGatewayRequest("send", "GET", new URLSearchParams({ to: "a@b.co" }), {})).toThrow(EmailProxyError);
  });
});

describe("email attachments (Ray 2026-12-07)", () => {
  it("send passes the attachment paths on", () => {
    const r = emailGatewayRequest("send", "POST", new URLSearchParams(), { to: "a@b.co", subject: "Quote", body: "Attached.", attachments: ["work/quote.pdf"] });
    expect(r.payload.attachments).toEqual(["work/quote.pdf"]);
  });
  it("refuses paths that climb out, too many files, or a non-list", () => {
    expect(() => attachmentPaths(["../secrets.txt"])).toThrow(EmailProxyError);
    expect(() => attachmentPaths(Array.from({ length: 11 }, (_, i) => `f${i}.pdf`))).toThrow(/at most 10/);
    expect(() => attachmentPaths([1])).toThrow(EmailProxyError);
    expect(attachmentPaths("bid.pdf")).toEqual(["bid.pdf"]);
  });
  it("reads each file and sends name and base64 bytes", async () => {
    const got = await loadAttachments(["work/bid pack.pdf"], async () => new Uint8Array([104, 105]));
    expect(got).toEqual([{ name: "bid pack.pdf", data: "aGk=" }]);
  });
  it("stops at 20 MB in all and says when a file can't be read", async () => {
    await expect(loadAttachments(["a", "b"], async () => new Uint8Array(MAX_ATTACHMENT_BYTES / 2 + 1))).rejects.toThrow(/20 MB/);
    await expect(loadAttachments(["missing.pdf"], async () => { throw new Error("nope"); })).rejects.toThrow(/could not read missing.pdf/);
  });
});

describe("unsubscribe only on the owner's explicit ask (Ray 2026-12-11)", () => {
  it("'organize my inbox' never reaches Pulsar's unsubscribe", () => {
    for (const words of ["organize my inbox", "clean up my email", "sort my mail", ""]) {
      expect(() => emailGatewayRequest("unsubscribe", "POST", new URLSearchParams(), { uid: "7", owner_words: words })).toThrow(/did not ask to unsubscribe/);
    }
  });
  it("an explicit ask passes, and Pulsar checks the owner's words again", () => {
    const r = emailGatewayRequest("unsubscribe", "POST", new URLSearchParams(), { uid: "7", owner_words: "Unsubscribe me from the gym mails" });
    expect(r).toEqual({ cmd: "api.connectors.email.unsubscribe", payload: { uid: "7", owner_words: "Unsubscribe me from the gym mails" } });
  });
  it("the undo list and undo go to Pulsar", () => {
    expect(emailGatewayRequest("unsubscribed", "GET", new URLSearchParams(), {}).cmd).toBe("api.connectors.email.unsubscribed");
    expect(emailGatewayRequest("undo_unsubscribe", "POST", new URLSearchParams(), { sender: "n@shop.co" }).payload).toEqual({ sender: "n@shop.co" });
  });
});
