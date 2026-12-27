import { describe, expect, it } from "vitest";
import { type CorrectionRow, countCorrections, roleFor, standsOutLine, wordsLock } from "./corrections.js";
import { SENIOR_CHIEF_SPAWN_KEY } from "./hub-team.js";
import { ROLE_END, ROLE_START } from "./role-training.js";

const NOW = new Date("2026-12-26T12:00:00Z");
const ago = (days: number) => new Date(NOW.getTime() - days * 86_400_000);
const row = (kind: string, role: string, days: number, detail: CorrectionRow["detail"]): CorrectionRow => ({ kind, role, at: ago(days), detail });

describe("each time a Stick puts itself right (Ray 2026-12-26)", () => {
  it("counts them by kind and role, once each, with the week before", () => {
    const r = countCorrections(
      [
        row("draft_check", "Accounts Manager", 1, { kinds: ["figure", "tool"], right: true, cost_micros: 12_000 }),
        row("draft_check", "Sales User", 2, { kinds: ["figure"], right: false, cost_micros: 9_000 }),
        row("number_guard", "Accounts Manager", 2, { kinds: ["figure"], right: true, fault: true, cost_micros: 5_000 }),
        // Looked at again, and there was nothing wrong: no correction, but it did cost something.
        row("number_guard", "Sales User", 3, { kinds: ["figure"], right: true, fault: false, cost_micros: 5_000 }),
        row("own_correction", "", 3, { kinds: ["sent"], right: true }),
        row("draft_check", "Sales User", 9, { kinds: ["tool"], right: true, cost_micros: 90_000 }),
        // Written before the kinds were: a figure check, and something nobody knows.
        row("number_guard", "", 8, {}),
        row("draft_check", "", 1, { kinds: ["constructor"] }),
      ],
      200, 7, NOW,
    );
    expect(r).toMatchObject({ days: 7, answers: 200, total: 4, before: 2, right: 3, needless: 1, credits: 4 });
    expect(r.kinds.map((k) => [k.kind, k.count, k.before, k.right, k.previous])).toEqual([
      ["figure", 3, 2, 2, 1],
      ["sent", 1, 0, 1, 0],
      ["tool", 1, 1, 1, 1],
    ]);
    expect(r.kinds[0]!.roles).toEqual([{ role: "Accounts Manager", count: 2 }, { role: "Sales User", count: 1 }]);
    expect(r.roles).toEqual([{ role: "Accounts Manager", count: 2 }, { role: "Other", count: 1 }, { role: "Sales User", count: 1 }]);
  });

  it("reads each model's corrections as a share of its own answers (Ray 2026-12-27)", () => {
    const by = (model: string, kind = "figure", days = 1): CorrectionRow => ({ ...row("draft_check", "Sales User", days, { kinds: [kind], right: true }), model });
    const r = countCorrections(
      [by("openai/small-1"), by("small-1"), by("small-1", "tool"), by("big-2"), by("big-2"), by("big-2"), by("big-2"), by("small-1", "figure", 9), row("draft_check", "", 1, { kinds: ["figure"] })],
      450, 7, NOW, [{ model: "small-1", n: 50 }, { model: "big-2", n: 400 }, { model: "quiet-3", n: 30 }, { model: null, n: 5 }],
    );
    expect(r.models).toEqual([
      { model: "small-1", answers: 50, count: 3, share: 6 },
      { model: "big-2", answers: 400, count: 4, share: 1 },
      { model: "quiet-3", answers: 30, count: 0, share: 0 },
    ]);
    expect(r.kinds.find((k) => k.kind === "figure")!.models).toEqual([{ model: "big-2", count: 4 }, { model: "small-1", count: 2 }]);
    expect(standsOutLine(r)).toContain(" By model: small-1 6% of its 50 answers, big-2 1% of its 400 answers, quiet-3 0% of its 30 answers. The numbers");
  });

  it("has a line for the weekly read only when one kind stands out", () => {
    const many = (n: number, kind: string, days = 1) => Array.from({ length: n }, () => row("draft_check", "Sales User", days, { kinds: [kind], right: true }));
    const line = (rows: CorrectionRow[]) => standsOutLine(countCorrections(rows, 100, 7, NOW));
    expect(line(many(4, "figure"))).toBeUndefined();
    expect(line([...many(5, "figure"), ...many(5, "tool"), ...many(5, "figure", 9), ...many(5, "tool", 9)])).toBeUndefined();
    expect(line([...many(6, "figure"), ...many(2, "tool"), ...many(1, "figure", 9)])).toBe(
      "Your Sticks put themselves right 8 times this week. Most often: a figure with nothing behind it, 6 times (the week before: 1). The numbers are under Errors.",
    );
  });

  it("names a role of ours, and never one that a business made up", () => {
    const has = (roles: string) => ({ spawnKey: null, instructions: `${ROLE_START}\nYour roles: ${roles}.\n${ROLE_END}` });
    expect(roleFor(has("Night shift at Thabo's, Accounts Manager"))).toBe("Accounts Manager");
    expect(roleFor(has("Night shift at Thabo's"))).toBe("Other");
    expect(roleFor({ spawnKey: SENIOR_CHIEF_SPAWN_KEY, instructions: "" })).toBe("Chief of staff");
    expect(roleFor(undefined)).toBe("Other");
  });

  it("keeps words that only this engine can read", () => {
    const { lock, open } = wordsLock("one secret");
    const locked = lock("The total is R57,310.");
    // With its comma: the locked words are random letters and digits, so "57" alone turns up in them now and then.
    expect(locked).not.toContain("57,310");
    expect(open(locked)).toBe("The total is R57,310.");
    expect(wordsLock("another").open(locked)).toBeUndefined();
  });
});
