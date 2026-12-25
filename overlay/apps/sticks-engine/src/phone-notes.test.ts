import { describe, expect, it, vi } from "vitest";
import { buildApprovalAskBlock } from "../../../packages/adapters/src/approvals/approval-ask.ts";
import type { Block, WaitingRow } from "./home.js";
import { answerFromPhone, phoneAsk } from "./phone-notes.js";

// Ray 2026-12-25, "Yes, build all three": Approve on the notification only when it shows the whole question; money, a
// signature or a long one opens the app.
const row = (block: Block): WaitingRow => ({
  waiting: { question: "Q", site: null, answer_by: null, message: "m1", asked_at: "2026-12-22T07:40:00.000Z", stick: { id: "s1", name: "Thandi", role: "Sales", color: null, pronouns: "she" } },
  space: "sp1",
  run: "r1",
  team: null,
  block,
  blocks: [block],
});
const actions = [{ id: "allow", label: "Send" }, { id: "always", label: "Always allow" }, { id: "deny", label: "Don't send" }];
const mail = { kind: "email", to: "orders@mokoena.example", subject: "Your quote", body: "Hi,\n\nPaving, 40 square metres: R18,400.\n\nThandi" };
const ask = (values: Block = mail, more: Block = {}): Block => ({ kind: "ask", text: "Allow Gmail send?", status: "pending", approvalEffectId: "e1", app: "Gmail", actions, outgoingDraft: { values }, ...more });
const may = (block: Block) => {
  const a = phoneAsk(row(block));
  return [a.one_tap, a.long];
};
/** As the engine itself makes the question for a tool a Stick wants to use. */
const real = (tool: string, args: Record<string, unknown>) =>
  buildApprovalAskBlock("e1", tool, args, [], { allowOutgoingDraft: true } as never) as unknown as Block;

describe("what a notification may do with a question", () => {
  it("answers a short email or message right there, and shows all of it", () => {
    expect(phoneAsk(row(ask()))).toMatchObject({ message: "m1", stick: { id: "s1", name: "Thandi" }, one_tap: true, long: false, draft: mail });
    expect(phoneAsk(row(ask({ kind: "message", to: "+27 82 000 0000", body: "On my way." })))).toMatchObject({ one_tap: true, draft: { kind: "message", subject: "", body: "On my way." } });
    expect(may(ask(mail, { detail: JSON.stringify({ to: mail.to, subject: mail.subject, body: mail.body }) }))).toEqual([true, false]);
  });

  it("opens the app for a long one", () => {
    expect(may(ask({ ...mail, body: "word ".repeat(100) }))).toEqual([false, true]);
    expect(may(ask({ ...mail, body: Array.from({ length: 12 }, (_, i) => `- ${i}`).join("\n") }))).toEqual([false, true]);
    expect(phoneAsk(row(ask({ ...mail, body: "word ".repeat(100) }))).draft).toBeNull();
  });

  it("opens the app for everything else", () => {
    const no: Block[] = [
      { kind: "ask", text: "Pay Cape Town Traders R1,900?", status: "pending", approvalEffectId: "e1", actions, detail: "amount: 1900" },
      { kind: "ask", text: "Submit this tender?", status: "pending", actions, detailFormat: "code", detail: JSON.stringify({ tender_submit: { tender: "T1" } }) },
      { kind: "ask", text: "What should I call it?", status: "pending" },
      ask({ kind: "post", body: "Fresh bread" }),
      ask({ ...mail, to: "" }),
      ask({ ...mail, body: "" }),
      ask({ ...mail, cc: "boss@example.com" }),
      ask({ ...mail, attachments: ["quote.pdf"] }),
      ask(mail, { detail: `to: ${mail.to}\nsubject: ${mail.subject}\nbody: ${mail.body}\nattachments: quote.pdf` }),
      ask(mail, { print: { doc_type: "Sales Invoice", name: "INV-1" } }),
      ask(mail, { stuck: {} }),
      ask(mail, { something_new: true }),
      ask(mail, { actions: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] }),
    ];
    for (const b of no) expect(may(b), JSON.stringify(b)).toEqual([false, false]);
  });

  it("goes by the question as the engine really makes it", () => {
    const args = { to: mail.to, subject: mail.subject, body: mail.body };
    const plain = real("gmail_send", args);
    const withFile = real("email_send", { ...args, attachments: ["quote.pdf"], cc: "boss@example.com" });
    console.log("REAL", JSON.stringify([plain, withFile, real("pulsar_submit", { area: "accounts", doctype: "Payment Entry", name: "PE-1" })]));
    expect(may(plain)).toEqual([true, false]);
    expect(may(withFile)).toEqual([false, false]);
    expect(may(real("pulsar_submit", { area: "accounts", doctype: "Payment Entry", name: "PE-1" }))).toEqual([false, false]);
  });
});

describe("a tap on the notification", () => {
  const tap = async (block: Block, given: Record<string, unknown> = {}, status = 200) => {
    const send = vi.fn(async (_space: string, _input: unknown) => new Response("{}", { status }));
    const out = await answerFromPhone([row(block)], { message: "m1", yes: true, seal: phoneAsk(row(block)).seal, ...given }, send as never);
    return { out, sent: send.mock.calls.map((c) => c[1] as { answer: string }) };
  };

  it("sends the draft that was shown, or the no", async () => {
    const yes = await tap(ask());
    expect(yes.out).toEqual({ status: 200, body: { answered: true } });
    expect(JSON.parse(yes.sent[0]!.answer)).toEqual({ outgoingDraft: mail });
    const no = await tap(ask(), { yes: false });
    expect(no.sent[0]!.answer).toBe("deny");
  });

  it("sends nothing for a question that changed, is gone, or belongs in the app", async () => {
    const seal = phoneAsk(row(ask())).seal;
    for (const [got, error] of [
      [await tap(ask({ ...mail, to: "somebody@else.example" }), { seal }), "changed"],
      [await tap(ask(), { seal: undefined }), "changed"],
      [await tap(ask(), { message: "m2" }), "not_waiting"],
      [await tap(ask(mail, { stuck: {} })), "open_the_app"],
      [await tap(ask({ ...mail, body: "word ".repeat(100) }), { yes: false }), "open_the_app"],
    ] as const) {
      expect(got.out, error).toMatchObject({ status: 409, body: { error } });
      expect(got.sent).toEqual([]);
    }
    expect((await tap(ask(), { yes: "allow" })).out.status).toBe(400);
    expect((await tap(ask(), {}, 409)).out).toMatchObject({ status: 409, body: { error: "not_waiting" } });
  });
});
