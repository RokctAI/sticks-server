import { describe, expect, it } from "vitest";
import { toolRequiresApproval, toolResultTaintsRun } from "../../../packages/core/src/index.ts";
import { asked, CALL_ACTIONS, callCard, gaveUpPrompt, sameNumber, spokePrompt, type ToCall, wontPrompt } from "./call-card.js";
import { stickToolRequest } from "./stick-tools.js";
import { answerCard } from "./waiting.js";

// Made-up people and numbers.
const SIPHO: ToCall = { name: "Sipho Nkosi", kind: "customer", number: "072 555 0142", why: "Invoice INV-0142 for R2,450.00 is 12 days late, and two emails got no answer.", say: ["Ask whether the invoice arrived.", "Ask on which day it will be paid."], about: "INV-0142", other: false };

describe("a Stick asks a person to call somebody (Ray 2026-12-23)", () => {
  it("needs a name, a reason and what to say", () => {
    expect(asked({})).toMatch(/who should be called/);
    expect(asked({ who: "Sipho" })).toMatch(/why a call is needed/);
    expect(asked({ who: "Sipho", why: "He is late" })).toMatch(/what to ask/);
    expect(asked({ who: " Sipho  Nkosi ", why: "He is late", say: "Ask when he pays" })).toEqual({ who: "Sipho Nkosi", why: "He is late", say: ["Ask when he pays"], about: "", number: "" });
    expect(asked({ who: "S", why: "w", say: ["1", "2", "", "3", "4", "5"] })).toMatchObject({ say: ["1", "2", "3", "4"] });
  });

  it("says it all in words, so that an app or a website that doesn't draw the card shows a question with choices", () => {
    const card = callCard(SIPHO);
    expect(card.text).toBe("Can you call Sipho Nkosi?\n072 555 0142 (customer)\n\nWhy: Invoice INV-0142 for R2,450.00 is 12 days late, and two emails got no answer.\n\nWhat to say:\n- Ask whether the invoice arrived.\n- Ask on which day it will be paid.");
    expect(JSON.parse(card.detail)).toEqual({ call_person: { name: "Sipho Nkosi", kind: "customer", number: "072 555 0142", why: SIPHO.why, say: SIPHO.say, about: "INV-0142", other: false, again: true } });
    expect(callCard(SIPHO, 2).detail).toContain('"again":false'); // after the third call without an answer it doesn't come back
    // The Sticks app takes typed words only under a list of choices that go by these names.
    for (const a of CALL_ACTIONS) expect(a.id).toMatch(/^choice-\d$/);
    const block = { kind: "ask", text: card.text, detail: card.detail, detailFormat: "code", status: "pending", actions: CALL_ACTIONS.map((a) => ({ ...a })) };
    const shown = answerCard({ waiting: {} as never, block: block as never, blocks: [block] as never });
    expect(shown.detail).toBe("");
    expect(shown.full).toContain("072 555 0142");
    expect(shown.options.map((o) => o.label)).toEqual(["We spoke", "No answer", "Remind me later", "I won't call"]);
  });

  it("says when the Stick had read another number, without that number", () => {
    const { text } = callCard({ ...SIPHO, kind: "", other: true });
    expect(text).toContain("072 555 0142\n");
    expect(text).toContain("I read another number somewhere. This one is from your own records.");
  });

  it("knows one number in its different writings", () => {
    expect(sameNumber("072 555 0142", "+27 72 555 0142")).toBe(true);
    expect(sameNumber("072 555 0142", "(072) 555-0143")).toBe(false);
    expect(sameNumber("", "072 555 0142")).toBe(false);
  });

  it("goes on from what the person wrote, and never makes up what was said", () => {
    expect(spokePrompt(SIPHO, "He pays on Friday")).toMatch(/called Sipho Nkosi, about INV-0142.*"He pays on Friday".*You know nothing else of the call/s);
    expect(spokePrompt(SIPHO)).toMatch(/Never guess what was said/);
    expect(wontPrompt({ ...SIPHO, about: "" })).toMatch(/won't call Sipho Nkosi\. Don't ask them to call about this again/);
    expect(gaveUpPrompt(SIPHO)).toContain("3 times");
  });

  it("is a tool of every Stick that asks no approval, and what it answers counts as from outside", () => {
    expect(stickToolRequest("ask_to_call", { who: "Sipho" }, { stickId: "thandi", threadId: "chat" }, new Set())).toMatchObject({ method: "POST", path: "/internal/call-card", body: { who: "Sipho", stick_id: "thandi" } });
    expect(toolRequiresApproval("ask_to_call", false)).toBe(false);
    expect(toolResultTaintsRun("ask_to_call")).toBe(true);
  });
});
