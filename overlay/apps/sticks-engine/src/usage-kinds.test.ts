import { describe, expect, it, vi } from "vitest";

vi.mock("./lead-stick.js", () => ({ BRIEF_NAME: "Morning brief", INBOX_WATCH_NAME: "Inbox watch" }));
vi.mock("./follow-up-watch.js", () => ({ FOLLOW_UP_NAME: "Waiting on replies" }));
vi.mock("./weekly-review.js", () => ({ REVIEW_NAME: "Weekly review" }));
const { summarise, workKind } = await import("./usage-kinds.js");
const BRIEF_NAME = "Morning brief";

describe("workKind", () => {
  it("sorts runs into kinds", () => {
    expect(workKind({ trigger: "routine", routine: null, meeting: true })).toBe("meetings");
    expect(workKind({ trigger: "routine", routine: BRIEF_NAME, meeting: false })).toBe("briefs");
    expect(workKind({ trigger: "messaging", routine: null, meeting: false })).toBe("chats");
    expect(workKind({ trigger: null, routine: null, meeting: false })).toBe("chats");
    expect(workKind({ trigger: "routine", routine: "Pay day", meeting: false })).toBe("scheduled");
  });
});

describe("summarise", () => {
  const row = (bot: string, trigger: string, used: number, day = "2026-12-12") => ({ bot, bot_name: bot.toUpperCase(), trigger, routine: null, model: "m", used, day, usage: { input: 10, output: 5 } });
  it("keeps one kind and ranks Sticks by cost", () => {
    const out = summarise([row("a", "user", 20_000), row("b", "user", 50_000), row("a", "routine", 90_000), row("m", "user", 10_000)], "chats", new Set(["m"]), "7d");
    expect(out.totals.runs).toBe(2);
    expect(out.totals.costUsd).toBeCloseTo(0.07);
    expect(out.bots.map((b) => b.id)).toEqual(["b", "a"]);
    expect(out.totals.totalTokens).toBe(30);
  });
});
