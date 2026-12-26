import { describe, expect, it } from "vitest";
import { cleanLanguage, feedbackSummary, rateReply, ReplyFeedbackError } from "./reply-feedback.js";

function fakeDb() {
  const events = new Map([["a1", "t1"], ["a2", "t1"], ["b1", "t2"]]);
  const threads = new Map([["t1", "s1"], ["t2", "s2"]]);
  const orgOfStick: Record<string, string> = { s1: "org-a", s2: "org-b" };
  const rows = new Map<string, { bot_id: string; vote: number; reason: string | null; language: string }>();
  const query = async (sql: string, v: unknown[] = []) => {
    if (sql.includes("FROM events e JOIN threads")) {
      const t = events.get(v[0] as string);
      return t ? [{ id: v[0], threadId: t, botId: threads.get(t) }] : [];
    }
    if (sql.trimStart().startsWith("INSERT")) {
      rows.set(v[0] as string, { bot_id: v[2] as string, vote: v[3] as number, reason: v[4] as string | null, language: v[5] as string });
      return [];
    }
    if (sql.includes("GROUP BY")) {
      const g = new Map<string, { bot_id: string; language: string; vote: number; reason: string; n: number }>();
      for (const r of rows.values()) {
        const org = orgOfStick[r.bot_id];
        if (v[0] !== null && v[0] !== org) continue;
        const k = [r.bot_id, r.language, r.vote, r.reason ?? ""].join("|");
        const e = g.get(k) ?? { bot_id: r.bot_id, language: r.language, vote: r.vote, reason: r.reason ?? "", n: 0 };
        e.n++;
        g.set(k, e);
      }
      return [...g.values()].map((e) => ({ ...e, n: String(e.n) }));
    }
    return [];
  };
  return { query, rows };
}

describe("reply feedback", () => {
  it("stores votes per Stick and language, latest vote wins", async () => {
    const db = fakeDb();
    await rateReply(db.query, { message_id: "a1", vote: 1, language: "ve" });
    await rateReply(db.query, { message_id: "a1", vote: -1, reason: "translation", language: "ve" });
    await rateReply(db.query, { message_id: "a2", vote: 1 });
    await rateReply(db.query, { message_id: "b1", vote: -1, reason: "too_long", language: "af" });
    expect(db.rows.size).toBe(3);
    const sum = await feedbackSummary(db.query);
    expect(sum).toContainEqual({ stickId: "s1", language: "ve", up: 0, down: 1, reasons: { translation: 1 } });
    expect(sum).toContainEqual({ stickId: "s1", language: "en", up: 1, down: 0, reasons: {} });
    expect(sum).toContainEqual({ stickId: "s2", language: "af", up: 0, down: 1, reasons: { too_long: 1 } });
  });

  it("refuses bad input", async () => {
    const db = fakeDb();
    await expect(rateReply(db.query, { vote: 1 })).rejects.toBeInstanceOf(ReplyFeedbackError);
    await expect(rateReply(db.query, { message_id: "a1", vote: 2 })).rejects.toThrow("vote");
    await expect(rateReply(db.query, { message_id: "a1", vote: -1, reason: "rude" })).rejects.toThrow("reason");
    await expect(rateReply(db.query, { message_id: "zz", vote: 1 })).rejects.toThrow("no such message");
  });

  it("cleans the language tag", () => {
    expect(cleanLanguage("VE")).toBe("en");
    expect(cleanLanguage("ve")).toBe("ve");
    expect(cleanLanguage("af")).toBe("af");
    expect(cleanLanguage("'; drop")).toBe("en");
    expect(cleanLanguage(undefined)).toBe("en");
  });
});

describe("reply feedback scope", () => {
  it("counts only the caller's organization when it names one", async () => {
    const db = fakeDb();
    await rateReply(db.query, { message_id: "a1", vote: 1, language: "ve" });
    await rateReply(db.query, { message_id: "b1", vote: -1, reason: "too_long", language: "af" });
    const mine = await feedbackSummary(db.query, "org-a");
    expect(mine.map((r) => r.stickId)).toEqual(["s1"]);
    expect((await feedbackSummary(db.query, "org-b")).map((r) => r.stickId)).toEqual(["s2"]);
    expect((await feedbackSummary(db.query)).map((r) => r.stickId).sort()).toEqual(["s1", "s2"]);
  });
});
