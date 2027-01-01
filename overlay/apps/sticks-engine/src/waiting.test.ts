import { describe, expect, it, vi } from "vitest";
import type { Block, WaitingRow } from "./home.js";
import { answerCard, answerValue, answerWaiting } from "./waiting.js";

// Agent queue item 480: the page on the website where a person answers a Stick.
const row = (block: Block, above: Block[] = []): WaitingRow => ({
  waiting: { question: "Q", site: null, answer_by: null, message: "m1", asked_at: "2026-12-22T07:40:00.000Z", stick: { id: "s1", name: "Sipho", role: "Sales", color: null, pronouns: "he" } },
  space: "sp1",
  run: "r1",
  thread: "t1",
  team: null,
  block,
  blocks: [...above, block],
});
const actions = [{ id: "yes", label: "Send" }, { id: "deny", label: "Don't send" }];

describe("answerCard", () => {
  it("gives the whole question, what was written above it and the options", () => {
    const card = answerCard(row({ kind: "ask", text: "Send the quote?\n\nIt is for 120 rolls.", detail: "R2,150", actions }, [{ kind: "text", text: "They want it by noon." }]));
    expect(card).toMatchObject({ full: "Send the quote?\n\nIt is for 120 rolls.", said: "They want it by noon.", detail: "R2,150", draft: null, options: actions, typed: false, in_app: false });
  });

  it("draws a step's question as its first paragraph, with everything else the yes is for under it (agent queue item 759)", () => {
    const step = { kind: "ask", approvalEffectId: "e1", actions };
    const text = "Send this email to zanele@example.com?\n\nSubject: Your quote\n\nHi Zanele,\n\nHere it is.";
    // The website's home has a yes of its own only where nothing stands under the question.
    expect(answerCard(row({ ...step, text }))).toMatchObject({ full: "Send this email to zanele@example.com?", detail: "Subject: Your quote\n\nHi Zanele,\n\nHere it is." });
    expect(answerCard(row({ ...step, text: "Move 2 emails?" }))).toMatchObject({ full: "Move 2 emails?", detail: "" });
    expect(answerCard(row({ ...step, text, detail: "x" }))).toMatchObject({ full: text, detail: "x" });
  });

  it("shows the access question in words, without the facts meant for the app (agent queue item 402)", () => {
    const text = "Ann, may Thandi open these?\nShe opens nothing until you say yes.";
    const detail = JSON.stringify({ record_access: { name: "Thandi", access: [] } });
    expect(answerCard(row({ kind: "ask", text, actions, detailFormat: "code", detail }))).toMatchObject({ full: text, detail: "", draft: null, options: actions });
    // Any other code stays as it is.
    expect(answerCard(row({ kind: "ask", text, actions, detailFormat: "code", detail: "SELECT 1" })).detail).toBe("SELECT 1");
  });

  it("shows a drafted email and a tender as drafts", () => {
    expect(answerCard(row({ kind: "ask", text: "Send?", actions, outgoingDraft: { values: { kind: "email", to: "a@example.com", subject: "Quote", body: "Hi" } } })).draft).toEqual({ kind: "email", to: "a@example.com", subject: "Quote", body: "Hi", reply_to: "", files: [] });
    const detail = JSON.stringify({ tender_submit: { tender: "Bread for schools", portal_url: "https://portal.example.com/x", summary: "R90,000", files: ["bid.pdf"] } });
    expect(answerCard(row({ kind: "ask", text: "Submit?", actions, detailFormat: "code", detail }))).toMatchObject({ detail: "", draft: { kind: "tender", to: "portal.example.com", subject: "Bread for schools", files: ["bid.pdf"] } });
  });

  it("leaves a secret to the app", () => {
    for (const secret of [{ input: "text" }, { loginFields: [] }, { credential: {} }, { oneTimeCode: {} }]) {
      expect(answerCard(row({ kind: "ask", text: "Sign in", actions, ...secret }))).toMatchObject({ in_app: true, options: [], typed: false });
      expect(answerValue(row({ kind: "ask", text: "Sign in", actions, ...secret }), { option: "yes" })).toBeUndefined();
    }
  });
});

describe("answerValue", () => {
  it("takes only an option the question has, and typed words only where they are an answer", () => {
    const plain = row({ kind: "ask", text: "Send?", actions });
    expect(answerValue(plain, { option: "yes" })).toBe("yes");
    expect(answerValue(plain, { option: "always" })).toBeUndefined();
    expect(answerValue(plain, { text: "Maybe" })).toBeUndefined();
    const stuck = row({ kind: "ask", text: "I'm stuck", stuck: {}, actions: [{ id: "a", label: "Try again" }, { id: "leave", label: "Leave it" }] });
    expect(answerValue(stuck, { option: "a" })).toBe("a");
    expect(answerValue(stuck, { text: " Use the old one " })).toBe("Use the old one");
    expect(answerValue(stuck, { text: "x".repeat(5_000) })).toBeUndefined();
  });

  it("sends the draft with a yes and only the no with a no", () => {
    const post = row({ kind: "ask", text: "Post?", actions, outgoingDraft: { values: { kind: "post", body: "Fresh bread", replyTo: "p1" } } });
    expect(JSON.parse(answerValue(post, { option: "yes" })!)).toEqual({ outgoingDraft: { kind: "post", replyTo: "p1", body: "Fresh bread" } });
    expect(answerValue(post, { option: "deny" })).toBe("deny");
  });
});

describe("answerWaiting", () => {
  it("takes words for a question with no buttons", () => {
    const open = row({ kind: "ask", text: "What should I call the project?" });
    expect(answerCard(open)).toMatchObject({ typed: true, in_app: false, options: [] });
    expect(answerValue(open, { text: "Bakery" })).toBe("Bakery");
  });

  it("sends to the question's own space, once it is still waiting", async () => {
    const send = vi.fn(async () => new Response("{}"));
    const rows = [row({ kind: "ask", text: "Send?", actions })];
    expect(await answerWaiting(rows, { message: "m1", option: "yes" }, send)).toEqual({ status: 200, body: { answered: true } });
    expect(send).toHaveBeenCalledWith("sp1", { botId: "s1", runId: "r1", messageId: "m1", answer: "yes" });
    expect((await answerWaiting(rows, { message: "m2", option: "yes" }, send)).status).toBe(409);
    expect((await answerWaiting(rows, { message: "m1", option: "x" }, send)).status).toBe(400);
    expect(send).toHaveBeenCalledTimes(1);
    expect((await answerWaiting(rows, { message: "m1", option: "yes" }, async () => new Response("", { status: 500 }))).status).toBe(502);
    expect((await answerWaiting(rows, { message: "m1", option: "yes" }, async () => new Response("", { status: 409 }))).status).toBe(409);
  });
});
