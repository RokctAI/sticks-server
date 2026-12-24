import { describe, expect, it } from "vitest";
import { fillDays, openQuestion, pronounsOf, shortQuestion, zoneOr } from "./home.js";
import { withHiring } from "./hiring.js";

const ask = (extra: Record<string, unknown>) => ({ kind: "ask", text: "Send it?", status: "pending", actions: [{ id: "yes", label: "Send" }], ...extra });

describe("openQuestion", () => {
  it("reads an open ask and a website ask", () => {
    expect(openQuestion([{ kind: "text", text: "Hello" }, ask({})])).toEqual({ question: "Send it?", site: null, answer_by: null });
    expect(openQuestion([ask({ site: "example.com" })])?.site).toBe("example.com");
  });

  it("gives a date to answer by only when a tender closes", () => {
    expect(openQuestion([ask({ tender: { closes: "2026-12-30" } })])?.answer_by).toBe("2026-12-30");
    expect(openQuestion([ask({ tender: { closes: "" } })])?.answer_by).toBeNull();
  });

  it("passes over what is answered or dismissed, a picker, and what it cannot read", () => {
    expect(openQuestion([ask({ status: "answered" }), ask({ dismissed: true }), ask({ answer: "yes" })])).toBeUndefined();
    expect(openQuestion([{ kind: "choice", question: "Q", options: [{ id: "a" }] }])).toBeUndefined();
    expect(openQuestion("ciphertext")).toBeUndefined();
  });
});

describe("shortQuestion", () => {
  it("keeps the first paragraph on one line, cut at a word", () => {
    expect(shortQuestion("Send the\nquote?\n\nIt is for 120 rolls.")).toBe("Send the quote?");
    const long = shortQuestion("word ".repeat(100));
    expect(long.length).toBeLessThanOrEqual(200);
    expect(long.endsWith("word…")).toBe(true);
  });
});

describe("fillDays", () => {
  it("has a row for every day, in the person's own time zone, and rounds the total once", () => {
    // 23:30 UTC on the 21st is already the 22nd in Johannesburg.
    const now = new Date("2026-12-21T23:30:00Z");
    const out = fillDays([{ day: "2026-12-22", used: "14000" }, { day: "2026-12-20", used: 14000 }, { day: "2026-10-01", used: 990000 }], "Africa/Johannesburg", now, 3);
    expect(out.days).toEqual([{ date: "2026-12-20", credits: 1 }, { date: "2026-12-21", credits: 0 }, { date: "2026-12-22", credits: 1 }]);
    expect(out.total).toBe(3);
  });
});

describe("zoneOr and pronounsOf", () => {
  it("falls back to UTC for a name it does not know", () => {
    expect(zoneOr("Africa/Johannesburg")).toBe("Africa/Johannesburg");
    expect(zoneOr("Mars/Base")).toBe("UTC");
    expect(zoneOr("x'; DROP TABLE runs")).toBe("UTC");
    expect(zoneOr(undefined)).toBe("UTC");
  });
  it("reads pronouns only when the text names one", () => {
    expect(pronounsOf("Sales (He/him)")).toBe("he");
    expect(pronounsOf("she / her")).toBe("she");
    expect(pronounsOf("Sales")).toBeNull();
    expect(pronounsOf("he/him or she/her")).toBeNull();
  });
  it("draws a chief of staff by its own pronouns, not by the pair in its hiring rule", () => {
    const rule = withHiring("You lead the hub. (He/him)", "chief");
    expect(pronounsOf("Senior chief of staff\nRuns the hub", rule)).toBe("he");
    expect(pronounsOf("HR (She/her)", withHiring("", "hr"))).toBe("she");
    expect(pronounsOf("Senior chief of staff", withHiring("You lead the hub.", "chief"))).toBeNull();
  });
});
