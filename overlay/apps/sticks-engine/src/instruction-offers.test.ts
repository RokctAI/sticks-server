import { describe, expect, it } from "vitest";
import { answerOffer, applyOffer, collectOffers, freeText, OFFER_PATH } from "./instruction-offers.js";
import type { SqlQuery } from "./plugin-draft-store.js";

describe("instruction offers (Ray 2026-12-12)", () => {
  it("keeps engine blocks and replaces only the free text", () => {
    const cur = "Old rules.\n\n<!-- sticks:owner-tasks -->\ntasks\n<!-- /sticks:owner-tasks -->";
    expect(freeText(cur)).toBe("Old rules.");
    expect(applyOffer(cur, "Write only. Never draw.")).toBe("Write only. Never draw.\n\n<!-- sticks:owner-tasks -->\ntasks\n<!-- /sticks:owner-tasks -->");
  });

  it("a note becomes one offer and is cleared; Update saves, Not now does not", async () => {
    const log: string[] = [];
    let bots = "Old.";
    const q: SqlQuery = async (sql, args = []) => {
      log.push(sql);
      if (sql.startsWith("UPDATE sticks_instruction_offers")) return args[1] === "update" ? [{ bot_id: "b1", proposed: "Write only." }] : [];
      if (sql.startsWith("SELECT instructions")) return [{ instructions: bots }];
      if (sql.startsWith("UPDATE bots")) {
        bots = args[1] as string;
        return [];
      }
      return [];
    };
    const written = async () => [{ id: "d1", botId: "b1", path: OFFER_PATH, revision: 1, content: "Write only." }];
    expect(await collectOffers(q, { written })).toBe(1);
    expect(log.some((s) => s.startsWith("UPDATE memory_documents SET content = ''"))).toBe(true);
    expect((await answerOffer(q, "o1", "not_now")).saved).toBe(false);
    expect(bots).toBe("Old.");
    expect((await answerOffer(q, "o1", "update")).saved).toBe(true);
    expect(bots).toBe("Write only.");
    await expect(answerOffer(q, "o1", "yes")).rejects.toThrow();
  });
});
