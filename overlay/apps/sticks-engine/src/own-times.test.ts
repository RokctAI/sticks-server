import { describe, expect, it } from "vitest";
import { mailWentOut, readTimes } from "./own-times.js";

// Ray 2026-12-25, "Yes, build all three": hours saved are the owner's own times, times what the Sticks really did.
describe("the owner's own times", () => {
  it("takes whole minutes for all three, and nothing else", () => {
    expect(readTimes({ invoice: 10, quote: 30, email: 0, more: 1 })).toEqual({ invoice: 10, quote: 30, email: 0 });
    for (const bad of [null, "10", {}, { invoice: 10, quote: 30 }, { invoice: 10, quote: 30, email: "5" }, { invoice: 1.5, quote: 1, email: 1 }, { invoice: -1, quote: 1, email: 1 }, { invoice: 481, quote: 1, email: 1 }]) {
      expect(readTimes(bad)).toBeUndefined();
    }
  });

  it("counts an email only when the mailbox says that it went", () => {
    expect(mailWentOut("gmail_send", { id: "m1", threadId: "t1" })).toBe(true);
    expect(mailWentOut("email_send", { message: { status: "sent", message_id: "<a@b>" } })).toBe(true);
    expect(mailWentOut("m365_send_mail", { sent: true })).toBe(true);
    for (const [tool, result] of [["gmail_send", {}], ["gmail_send", "not set up"], ["email_send", { message: { status: "error" } }], ["email_send", null], ["m365_send_mail", { error: "no" }], ["gmail_search", { id: "m1" }]] as const) {
      expect(mailWentOut(tool, result), tool).toBe(false);
    }
  });
});
