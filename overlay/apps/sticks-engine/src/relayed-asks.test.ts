import { describe, expect, it } from "vitest";
import type { WaitingRow } from "./home.js";
import { closedWith, relayOf } from "./relayed-asks.js";

const row = (block: Record<string, unknown>, team: WaitingRow["team"] = null): WaitingRow => ({
  waiting: {
    question: String(block.text ?? "").split("\n")[0]!, site: null, answer_by: null, message: "m1", asked_at: "2027-01-02T08:00:00.000Z",
    stick: { id: "b1", name: "Sipho", role: "HR", color: null, pronouns: "he" },
  },
  space: "s1", run: "r1", thread: "t1", team, block: { kind: "ask", status: "pending", ...block }, blocks: [block],
});
const YES_NO = [{ id: "allow", label: "Yes" }, { id: "deny", label: "No" }];
const card = (r: ReturnType<typeof relayOf>) => (r && "card" in r ? r.card : undefined);
const note = (r: ReturnType<typeof relayOf>) => (r && "note" in r ? r.note : undefined);

describe("a company's card in the senior chief's chat", () => {
  it("names the Stick and the company, keeps the whole question and its answers, and nothing of the approval itself", () => {
    const c = card(relayOf(row({ text: "Hire a cashier?\n\nName: Anna", approvalEffectId: "e1", about: "Anna, cashier", actions: YES_NO }), "Karoo Ceramics"));
    expect(c).toEqual({
      kind: "ask", text: "Sipho of Karoo Ceramics asks: Hire a cashier?\n\nName: Anna", about: "Karoo Ceramics: Anna, cashier", relayed: true, status: "pending", actions: YES_NO,
    });
  });
  it("shows a whole email once", () => {
    const values = { kind: "email", to: "a@x.co", subject: "Pots", body: "They are ready." };
    const draft = { outgoingDraft: { source: "sticks", values }, actions: YES_NO };
    expect(card(relayOf(row({ text: "Send this email?", ...draft }), "Karoo"))!.text).toBe("Sipho of Karoo asks: Send this email?\n\nTo: a@x.co\n\nSubject: Pots\n\nThey are ready.");
    const said = card(relayOf(row({ text: "Send this email to a@x.co?\n\nSubject: Pots\n\nThey are ready.", ...draft }), "Karoo"))!.text as string;
    expect(said.split("They are ready.")).toHaveLength(2);
  });
  it("offers no standing yes", () => {
    const c = card(relayOf(row({ text: "Open x.co?", actions: [...YES_NO, { id: "always", label: "Always" }, { id: "always_any_site", label: "Every site" }] }), "Karoo"));
    expect(c!.actions).toEqual(YES_NO);
  });
  it("says in one line where a question waits that a copy can't answer", () => {
    for (const block of [
      { text: "Your password?", input: "secret", actions: YES_NO },
      { text: "What is the price?" },
      { text: "Post this?", picture: { artifactId: "a1", name: "pot.png" }, actions: YES_NO },
      { text: "Connect an app?", detailFormat: "code", detail: JSON.stringify({ connect_app: { apps: [] } }), actions: YES_NO },
      { text: `Long? ${"x".repeat(6_000)}`, actions: YES_NO },
    ])
      expect(note(relayOf(row(block), "Karoo")), block.text.slice(0, 20)).toMatch(/^Sipho of Karoo waits for you: [\s\S]+This one is answered in the chat with Sipho\.$/);
    expect(note(relayOf(row({ text: "What is the price?" }, { id: "g1", name: "Sales" }), "Karoo"))).toContain("in the team chat Sales");
  });
  it("recommends nothing where the question itself doesn't", () => {
    expect(card(relayOf(row({ text: "Delete it?", recommend: false, actions: YES_NO }), "Karoo"))).toMatchObject({ recommend: false });
    expect(card(relayOf(row({ text: "Delete it?", actions: YES_NO }), "Karoo"))).not.toHaveProperty("recommend");
  });
  it("in the business itself names only the Stick, keeps a picture, and isn't read by the chief of staff", () => {
    const picture = { artifactId: "a1", name: "pot.png" };
    expect(card(relayOf(row({ text: "Post this?\n\nNew pots.", about: "Post this: New pots", picture, recommend: false, approvalEffectId: "e1", actions: [...YES_NO, { id: "always", label: "Always" }] })))).toEqual({
      kind: "ask", text: "Sipho asks: Post this?\n\nNew pots.", about: "Sipho: Post this: New pots", relayed: true, displayOnly: true, status: "pending", actions: YES_NO, picture, recommend: false,
    });
    // These stay where they are, and the chief of staff says so in words.
    expect(note(relayOf(row({ text: "Your password?", input: "secret", actions: YES_NO })))).toContain("in the chat with Sipho");
  });
  it("leaves out tenders, and copies no copy", () => {
    expect(relayOf(row({ text: "Bid?", tender: { title: "x" }, actions: YES_NO }), "Karoo")).toBeUndefined();
    expect(relayOf(row({ text: "x", displayOnly: true, actions: YES_NO }), "Karoo")).toBeUndefined();
    expect(relayOf(row({ text: "x", relayed: true, actions: YES_NO }), "Karoo")).toBeUndefined();
  });
  it("closes with what was answered", () => {
    const ask = (x: Record<string, unknown>) => [{ kind: "text", text: "a" }, { kind: "ask", text: "?", ...x }];
    expect(closedWith(ask({ status: "answered", answer: "deny" }))).toBe("deny");
    expect(closedWith(ask({ status: "answered", answer: "always" }))).toBe("allow");
    expect(closedWith(ask({ status: "answered", answer: '{"outgoingDraft":{}}' }))).toBe("allow");
    expect(closedWith(ask({ status: "answered", answer: "deny", expired: true }))).toBe("Not done: nobody answered in time");
    expect(closedWith(ask({ status: "pending" }))).toBe("No longer open");
    expect(closedWith(undefined)).toBe("No longer open");
  });
});
