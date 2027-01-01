import { describe, expect, it } from "vitest";
import { isConversationalRun } from "../../../packages/core/src/runs/run-state.ts";
import { CHAT_STYLE, SHORT_REPLIES_OFF, chatStyleNote } from "./chat-style.js";
import { DEFAULT_BLOCK } from "./first-boot.js";

const deps = (instructions: string | null) => ({ instructions: async () => instructions, conversational: isConversationalRun });
const at = (trigger: string) => ({ botId: "b1", trigger });

describe("a Stick writes as people do on WhatsApp (Ray 2026-12-29)", () => {
  it("is told so on every turn that a person waits on, whatever its own instructions hold", async () => {
    for (const trigger of ["user", "follow_up", "messaging", "reaction", "helper_result"]) expect(await chatStyleNote(deps(null), at(trigger))).toBe(CHAT_STYLE);
    expect(await chatStyleNote(deps(`You are Olivia.\n\n${DEFAULT_BLOCK}`), at("user"))).toBe(CHAT_STYLE);
  });

  it("leaves briefs, tickets, helpers and what Sticks write to one another alone", async () => {
    for (const trigger of ["routine", "tickets", "helper", "bot_message", "webhook", "created"]) expect(await chatStyleNote(deps(null), at(trigger))).toBeUndefined();
  });

  it("goes by the owner's own switch in the app, and by the style when the switch can't be read", async () => {
    expect(await chatStyleNote(deps(`You are Olivia.\n\n${SHORT_REPLIES_OFF}: answer in full.\n<!-- /sticks:short-replies -->`), at("user"))).toBeUndefined();
    const on = "<!-- sticks:short-replies -->\nIn chat replies, be brief.\n<!-- /sticks:short-replies -->";
    expect(await chatStyleNote(deps(on), at("user"))).toBe(CHAT_STYLE);
    const unread = { ...deps(null), instructions: () => Promise.reject(new Error("no database")) };
    expect(await chatStyleNote(unread, at("user"))).toBe(CHAT_STYLE);
  });

  it("keeps what must not get lost, and nothing beside it asks for more", () => {
    for (const kept of ["about 150 characters", "document, letter, draft", "unsafe, against the law or can cost them", "the right way to do it instead", "failed or you couldn't check something"]) expect(CHAT_STYLE).toContain(kept);
    expect(DEFAULT_BLOCK).not.toContain("what happens next");
  });
});
