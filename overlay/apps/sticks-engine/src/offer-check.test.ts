import { describe, expect, it } from "vitest";
import { offerable, onlyDoable, reminderTargets } from "./offer-check.js";
import { ROLE_STANCE } from "./role-packs.generated.js";

describe("offer only what works now", () => {
  it("a reminder is always offerable, even with no calendar and even if it claims to need one", () => {
    expect(offerable({ kind: "reminder", label: "Remind me at 7 PM" }, [])).toBe(true);
    expect(offerable({ kind: "reminder", label: "Remind me", needs: ["calendar"] }, [])).toBe(true);
  });
  it("a reminder goes to the in-app routine, and to the calendar only when connected", () => {
    expect(reminderTargets([])).toEqual(["routine"]);
    expect(reminderTargets(["calendar"])).toEqual(["routine", "calendar"]);
  });
  it("drops offers whose connection is missing", () => {
    const offers = [
      { kind: "reminder", label: "Remind me at 7 PM" },
      { kind: "meeting", label: "Book a call" },
      { kind: "email_reply", label: "Reply to Lowveld" },
      { kind: "other", label: "Open the site", needs: ["computer" as const] },
    ];
    expect(onlyDoable(offers, ["mail"]).map((o) => o.label)).toEqual(["Remind me at 7 PM", "Reply to Lowveld"]);
  });
  it("every Stick is told never to answer its own offer with I can't", () => {
    expect(ROLE_STANCE).toMatch(/Only offer what you can do right now/);
    expect(ROLE_STANCE).toMatch(/never answer your own offer with "I can't"/);
  });
});
