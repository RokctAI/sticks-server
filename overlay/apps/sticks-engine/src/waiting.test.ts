import { describe, expect, it, vi } from "vitest";
import type { Block, WaitingRow } from "./home.js";
import { answerCard, answerValue, answerWaiting } from "./waiting.js";

// Agent queue item 480: the page on the website where a person answers a Stick.
const row = (block: Block, above: Block[] = []): WaitingRow => ({
  waiting: { question: "Q", site: null, answer_by: null, message: "m1", asked_at: "2026-12-22T07:40:00.000Z", stick: { id: "s1", name: "Sipho", role: "Sales", color: null, pronouns: "he" } },
  space: "sp1",
  run: "r1",
  block,
  blocks: [...above, block],
});
const actions = [{ id: "yes", label: "Send" }, { id: "deny", label: "Don't send" }];

describe("answerCard", () => {
  it("gives the whole question, what was written above it and the options", () => {
    const card = answerCard(row({ kind: "ask", text: "Send the quote?\n\nIt is for 120 rolls.", detail: "R2,150", actions }, [{ kind: "text", text: "They want it by noon." }]));
    expect(card).toMatchObject({ full: "Send the quote?\n\nIt is for 120 rolls.", said: "They want it by noon.", detail: "R2,150", draft: null, options: actions, typed: false, in_app: false });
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
    const pick = row({ kind: "choice", question: "Which?", options: [{ id: "a", label: "One" }] });
    expect(answerValue(pick, { option: "a" })).toBe("One");
    expect(answerValue(pick, { text: " Neither " })).toBe("Neither");
    expect(answerValue(pick, { text: "x".repeat(5_000) })).toBeUndefined();
  });

  it("sends the draft with a yes and only the no with a no", () => {
    const post = row({ kind: "ask", text: "Post?", actions, outgoingDraft: { values: { kind: "post", body: "Fresh bread", replyTo: "p1" } } });
    expect(JSON.parse(answerValue(post, { option: "yes" })!)).toEqual({ outgoingDraft: { kind: "post", replyTo: "p1", body: "Fresh bread" } });
    expect(answerValue(post, { option: "deny" })).toBe("deny");
  });
});

describe("answerWaiting", () => {
  it("sends words into the chat for a question with no buttons", async () => {
    const send = vi.fn(async () => new Response("{}"));
    const open = row({ kind: "ask", text: "What should I call the project?" });
    expect(answerCard(open)).toMatchObject({ typed: true, in_app: false, options: [] });
    expect((await answerWaiting([open], { message: "m1", text: "Bakery" }, send)).status).toBe(200);
    expect(send).toHaveBeenCalledWith("sp1", "threads/send", { botId: "s1", text: "Bakery", clientNonce: expect.any(String) });
    const pick = row({ kind: "choice", question: "Which?", options: [{ id: "a", label: "One" }] });
    expect((await answerWaiting([pick], { message: "m1", option: "a" }, send)).status).toBe(200);
    expect(send).toHaveBeenLastCalledWith("sp1", "threads/send", { botId: "s1", text: "One", clientNonce: expect.any(String) });
  });

  it("sends to the question's own space, once it is still waiting", async () => {
    const send = vi.fn(async () => new Response("{}"));
    const rows = [row({ kind: "ask", text: "Send?", actions })];
    expect(await answerWaiting(rows, { message: "m1", option: "yes" }, send)).toEqual({ status: 200, body: { answered: true } });
    expect(send).toHaveBeenCalledWith("sp1", "threads/answer", { botId: "s1", runId: "r1", messageId: "m1", answer: "yes" });
    expect((await answerWaiting(rows, { message: "m2", option: "yes" }, send)).status).toBe(409);
    expect((await answerWaiting(rows, { message: "m1", option: "x" }, send)).status).toBe(400);
    expect(send).toHaveBeenCalledTimes(1);
    expect((await answerWaiting(rows, { message: "m1", option: "yes" }, async () => new Response("", { status: 500 }))).status).toBe(502);
    expect((await answerWaiting(rows, { message: "m1", option: "yes" }, async () => new Response("", { status: 409 }))).status).toBe(409);
  });
});
