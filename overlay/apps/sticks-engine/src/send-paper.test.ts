import { describe, expect, it } from "vitest";
import { toolAsksInEveryMode, toolRequiresApproval, toolResultTaintsRun } from "../../../packages/core/src/runs/action-approval.ts";
import { isDeferredTool } from "../../../packages/adapters/src/tools/builtin-tool-bridge.ts";
import { changedSinceAsked } from "./as-shown.js";
import { askWords, type Look } from "./ask-words.js";
import { NEW_WORK_TOOLS } from "./mailbox-check.js";
import type { GatewayCall } from "./plugin-tools.js";
import { addressGuard, lookAtPaper, NOT_SENT_CMD, paperGuard, SEEMS_WRITTEN, SEND_CMD, SEND_PAPER_PATH, sendPaper, type SendPaperDeps, writtenOut } from "./send-paper.js";
import { hiddenStickTools, stickToolRequest } from "./stick-tools.js";

const RAY = "ray@hub.test";
const ARGS = { paper: "invoice", number: "SINV-00007" };
const SHOWN = { name: "SINV-00007", kind: "invoice", to: "hello@riverside.test", customer: "Riverside Coffee", amount: 910, currency: "ZAR", draft: true };

const asked: Array<{ stick: string; who: string | undefined; cmd: string; payload: unknown }> = [];
const deps = (answer: unknown): SendPaperDeps => ({
  gateway: async (stick, who): Promise<GatewayCall> => async (cmd, payload) => {
    asked.push({ stick, who, cmd, payload });
    if (answer instanceof Error) throw answer;
    return answer;
  },
});

describe("a Stick sends a quote or an invoice as its PDF (Ray 2027-01-01)", () => {
  it("names it, with the person who asked, and says where it went", async () => {
    expect(await sendPaper(deps({ name: "SINV-00007", kind: "invoice", sent_to: "hello@riverside.test" }), "ethan", RAY, ARGS)).toMatchObject({ status: 200, body: { sent_to: "hello@riverside.test" } });
    expect(asked.at(-1)).toEqual({ stick: "ethan", who: RAY, cmd: SEND_CMD, payload: { name: "SINV-00007", paper: "invoice" } });
    await sendPaper(deps({ sent_to: "x" }), "ethan", RAY, { ...ARGS, email: " new@riverside.test ", attachments: ["/work/mine.pdf"] });
    expect(asked.at(-1)!.payload).toEqual({ name: "SINV-00007", paper: "invoice", email: "new@riverside.test" }); // never a file of its own
  });

  it("when it can't be sent it says so, and never that it may be typed instead", async () => {
    const all = [
      await sendPaper(deps({ problem: "The email with the PDF did not go." }), "ethan", RAY, ARGS),
      await sendPaper(deps(new Error("Whoever asked may not send this.")), "ethan", RAY, ARGS),
      await sendPaper(deps(null), "ethan", RAY, ARGS),
      await sendPaper({ gateway: async () => undefined }, "ethan", RAY, ARGS),
      await sendPaper(deps({ sent_to: "x" }), "ethan", undefined, ARGS),
      await sendPaper(deps({ sent_to: "x" }), "ethan", RAY, { paper: "order", number: "1" }),
      await sendPaper(deps({ sent_to: "x" }), "ethan", RAY, { paper: "quote" }),
    ];
    expect(all.map((r) => r.status)).toEqual([400, 400, 400, 503, 403, 400, 400]);
    for (const r of all) expect(r.body.error).toMatch(/Nothing was sent\. .*Never write the quote or invoice out/);
    expect(all[0]!.body.error).toContain("did not go");
    expect(all[1]!.body.error).toContain("may not send this");
  });

  it("reaches every Stick, always listed, and asks each time", () => {
    expect(hiddenStickTools(new Set())).not.toContain("send_paper");
    expect(stickToolRequest("send_paper", ARGS, { stickId: "s", threadId: "t" }, new Set())).toMatchObject({ method: "POST", path: SEND_PAPER_PATH, body: ARGS });
    expect([isDeferredTool("send_paper"), toolRequiresApproval("send_paper", false), toolAsksInEveryMode("send_paper"), toolResultTaintsRun("send_paper")]).toEqual([false, true, true, false]);
    expect(NEW_WORK_TOOLS).toContain("send_paper");
  });

  it("takes the customer's address along that the person told (agent queue item 1289)", async () => {
    await sendPaper(deps({ sent_to: "x" }), "ethan", RAY, { ...ARGS, address: " 12 Main Road\nMusina ", without_address: true });
    expect(asked.at(-1)!.payload).toEqual({ name: "SINV-00007", paper: "invoice", address: "12 Main Road\nMusina" });
    expect((await sendPaper(deps({ sent_to: "x" }), "ethan", RAY, { ...ARGS, address: "x".repeat(1_001) })).status).toBe(400);
  });

  it("asks for an address that a big tax invoice misses, once and before the card", async () => {
    const at = (args: Record<string, unknown>, missing?: string) => addressGuard(deps({ ...SHOWN, ...(missing ? { address_missing: missing } : {}) }), { stick: "ethan", args, requestedBy: RAY });
    for (const missing of ["customer", "both"]) expect(await at(ARGS, missing)).toMatch(/Nothing was sent, and nobody was asked\. SINV-00007 .* address of Riverside Coffee/);
    expect(asked.at(-1)!.payload).toMatchObject({ look: 1 }); // and sends nothing by that
    for (const [args, missing] of [[ARGS, undefined], [ARGS, "own"], [{ ...ARGS, without_address: true }, "customer"], [{ paper: "invoice" }, "customer"]] as const) expect(await at(args, missing)).toBeUndefined();
    // what can't be read, or can't be sent for another reason, is for the card to say
    for (const answer of [new Error("down"), { problem: "It has no email address here." }, null]) expect(await addressGuard(deps(answer), { stick: "ethan", args: ARGS, requestedBy: RAY })).toBeUndefined();
  });

  describe("its card", () => {
    const look = (answer: unknown): Look => async (tool, args) => (tool === "paper_look" ? lookAtPaper(deps(answer), "ethan", RAY, args) : undefined);
    const card = (answer: unknown) => askWords({ tool: "send_paper", args: ARGS, text: "Allow Send paper?", detail: "", reason: "", stick: "ethan", thread: "t", run: "r" }, look(answer));

    it("says for whom, how much and where to, and that a draft becomes final", async () => {
      const c = await card(SHOWN);
      expect(c.text).toBe("Send invoice SINV-00007 as its PDF: for Riverside Coffee, R910.00, to hello@riverside.test?\n\nThey get an email with the PDF, in your business's own look.\nIt is a draft now. Sending makes it final: then it can't be changed, only cancelled.");
      expect(c).toMatchObject({ yes: true, about: "Send invoice SINV-00007 as its PDF: for Riverside Coffee, R910.00, to hello@riverside.test" });
      expect(asked.at(-1)!.payload).toEqual({ name: "SINV-00007", paper: "invoice", look: 1 });
      expect((await card({ ...SHOWN, draft: false })).text).not.toContain("draft");
    });

    it("shows the address that goes on it, and whose is still missing", async () => {
      expect((await card({ ...SHOWN, address: "12 Main Road\nMusina\n0900" })).text).toContain("\nThis address goes on it, and stays with the customer: 12 Main Road, Musina, 0900.\n");
      for (const [missing, words] of [["own", "Your business's address isn't on it"], ["customer", "The customer's address isn't on it"], ["both", "Your business's address and the customer's aren't on it"]]) {
        const c = await card({ ...SHOWN, address_missing: missing });
        expect([c.yes, c.text.includes(`${words}, and a tax invoice above R5,000 needs it.`)]).toEqual([true, true]);
      }
      expect((await card({ ...SHOWN, address_missing: "theirs" })).text).not.toContain("address");
    });

    it("offers no yes when it can't be read or sent", async () => {
      for (const answer of [undefined, {}, new Error("down"), { problem: "Riverside Coffee has no email address here." }]) expect((await card(answer)).yes).toBe(false);
      expect((await card({ problem: "Riverside Coffee has no email address here." })).text).toContain("has no email address here");
    });

    it("a yes holds only for what it showed", async () => {
      const chat = async () => [[{ kind: "ask", approvalEffectId: "e", about: (await card(SHOWN)).about, answer: "allow" }]];
      const at = { stick: "ethan", thread: "t", run: "r", tool: "send_paper", args: ARGS };
      expect(await changedSinceAsked({ chat, look: look(SHOWN) }, at)).toBeUndefined();
      expect(await changedSinceAsked({ chat, look: look({ ...SHOWN, amount: 1200 }) }, at)).toContain("R1,200.00");
      expect(await changedSinceAsked({ chat, look: look({ ...SHOWN, to: "else@riverside.test" }) }, at)).toContain("else@riverside.test");
    });
  });
});

describe("a quote or an invoice is never written out, except to chase a balance", () => {
  const mail = (body: string, more: Record<string, unknown> = {}) => ({ to: "hello@riverside.test", subject: "Hello", body, ...more });
  const QUOTE = "Quotation\n- 3 x cake at R450.00\n- Delivery R50.00\nTotal R1,400.00";

  it("sees a number with an amount or a file, and a whole quote without a number", () => {
    expect(writtenOut("gmail_send", mail("Quote SAL-QTN-2026-00012 comes to R1,350.00"))).toEqual({ numbers: ["SAL-QTN-2026-00012"], typed: false });
    expect(writtenOut("m365_send_mail", mail("Invoice no. 1042: 1 200.00"))!.numbers).toEqual(["1042"]);
    expect(writtenOut("email_send", mail("See the file.", { attachments: ["/work/INV-1001.pdf"] }))!.numbers).toContain("INV-1001");
    expect(writtenOut("whatsapp_send_file", { to: "27", link: "https://files.test/a/INV-1001.pdf" })!.numbers).toContain("INV-1001");
    expect(writtenOut("whatsapp_send_text", { to: "27", text: QUOTE })).toEqual({ numbers: [], typed: true });
  });

  it("leaves other messages and steps alone", () => {
    expect(writtenOut("gmail_send", mail("I sent you quote QTN-7 this morning, did it arrive?"))).toBeUndefined();
    expect(writtenOut("gmail_send", mail("Lunch is R120.00 at 12:30"))).toEqual(undefined);
    expect(writtenOut("gmail_send", mail("Your account: total owed R900.00, paid R100.00, still to pay on the invoice R800.00"))).toBeUndefined();
    expect(writtenOut("gmail_search", { query: QUOTE })).toBeUndefined();
    expect(writtenOut("send_paper", ARGS)).toBeUndefined();
  });

  const guard = (names: unknown, now = () => 0) => paperGuard(deps(names instanceof Error ? names : { names }).gateway, now);
  const at = (args: Record<string, unknown>, tool = "gmail_send") => ({ stick: "ethan", thread: "t", requestedBy: RAY, tool, args });

  it("turns back what the customer hasn't got, each time, and names the way to send it", async () => {
    const g = guard(["SINV-00007"]);
    for (let i = 0; i < 2; i++) expect(await g(at(mail("Invoice SINV-00007 of R910.00")))).toMatch(/SINV-00007 hasn't gone to the customer yet.*send_paper/);
    expect(asked.at(-1)).toEqual({ stick: "ethan", who: RAY, cmd: NOT_SENT_CMD, payload: { names: ["SINV-00007"] } });
  });

  it("lets a balance be chased: what was sent or is late isn't named by Pulsar", async () => {
    expect(await guard([])(at(mail("Invoice SINV-00007 of R910.00 is 12 days overdue, total R910.00, paid R0.00")))).toBeUndefined();
  });

  it("holds nothing up when Pulsar can't say", async () => {
    for (const g of [guard(new Error("down")), guard("?"), paperGuard(async () => undefined), paperGuard(async () => { throw new Error("no"); })]) expect(await g(at(mail("Invoice SINV-00007 of R910.00")))).toBeUndefined();
  });

  it("a guess from the words alone is said once, so somebody else's quote can be written about", async () => {
    let now = 0;
    const g = guard([], () => now);
    expect(await g(at(mail(QUOTE)))).toBe(SEEMS_WRITTEN);
    expect(await g(at(mail(QUOTE)))).toBeUndefined();
    expect(await g(at(mail(QUOTE)))).toBe(SEEMS_WRITTEN);
    now += 31 * 60_000;
    expect(await g(at(mail(QUOTE)))).toBe(SEEMS_WRITTEN);
  });
});
