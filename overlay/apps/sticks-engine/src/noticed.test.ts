import { describe, expect, it } from "vitest";
import { answerNoticed, collectNoticed, NOTICED_PATH, parseNoticed } from "./noticed.js";
import type { SqlQuery } from "./plugin-draft-store.js";

describe("noticed for you (Ray 2026-12-11)", () => {
  it("reads title | why lines", () => {
    expect(parseNoticed("- Resend the label quote | Your 10 Dec request bounced\n\n* Finish the close-out\n")).toEqual([
      { title: "Resend the label quote", why: "Your 10 Dec request bounced" },
      { title: "Finish the close-out", why: "" },
    ]);
  });

  it("a note becomes items once, is cleared, and answers return the item", async () => {
    const inserted: unknown[][] = [];
    let cleared = false;
    const q: SqlQuery = async (sql, args = []) => {
      if (sql.startsWith("UPDATE memory_documents")) cleared = true;
      if (sql.startsWith("SELECT title")) return [{ title: "B" }];
      if (sql.startsWith("INSERT INTO sticks_noticed")) inserted.push(args);
      if (sql.startsWith("UPDATE sticks_noticed")) return [{ id: "n1", bot_id: "b1", title: "A", why: "why a", created_at: new Date(0) }];
      return [];
    };
    const written = async () => [{ id: "d1", botId: "b1", path: NOTICED_PATH, revision: 1, content: "- A | why a\n- B\n- a | dup" }];
    expect(await collectNoticed(q, { written })).toBe(1);
    expect(cleared).toBe(true);
    expect(inserted[0]![2]).toBe("A");
    expect((await answerNoticed(q, "n1", "do")).item?.title).toBe("A");
    await expect(answerNoticed(q, "n1", "yes")).rejects.toThrow();
  });
});
