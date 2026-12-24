import { describe, expect, it } from "vitest";
import { OWNER_PA_INSTRUCTIONS, ensureOwnerPa, ownerPaSpawnKey } from "./owner-pa.js";
import { saveOperator } from "./operator.js";

function fakeDb(existing?: { id: string; archived?: boolean }) {
  const calls: Array<[string, unknown[]]> = [];
  const query = async (text: string, values: unknown[] = []) => {
    calls.push([text, values]);
    if (text.includes(`WHERE "spawnKey"`)) return existing ? [{ id: existing.id, spaceId: "s1", userId: "u1" }] : [];
    if (text.startsWith(`SELECT "userId" FROM bots`)) return [{ userId: "u1" }];
    return [];
  };
  return { query, calls };
}

describe("owner's PA in Operator mode (Ray 2026-12-11)", () => {
  it("makes one PA owned by the owner, with its own spawn key", async () => {
    const db = fakeDb();
    const id = await ensureOwnerPa(db.query, "s1", "u1");
    const insert = db.calls.find(([t]) => t.startsWith("INSERT INTO bots"))!;
    expect(insert[1].slice(0, 3)).toEqual([id, "s1", "u1"]);
    expect(insert[1]).toContain(ownerPaSpawnKey("s1"));
    // Its pronouns stand in the description (stick-names.ts).
    expect((insert[1] as unknown[]).some((v) => typeof v === "string" && v.startsWith(OWNER_PA_INSTRUCTIONS))).toBe(true);
  });

  it("does not make a second PA, and brings an archived one back", async () => {
    const db = fakeDb({ id: "pa1", archived: true });
    expect(await ensureOwnerPa(db.query, "s1", "u1")).toBe("pa1");
    expect(db.calls.some(([t]) => t.startsWith("INSERT INTO bots"))).toBe(false);
    expect(db.calls.some(([t]) => t.includes(`SET "archivedAt" = NULL`))).toBe(true);
  });

  it("turning Operator on makes the owner's PA; turning it off does not", async () => {
    const on = fakeDb();
    await saveOperator(on.query, "s1", "kabelo", [{ name: "Thandi", email: "thandi@example.com" }]);
    expect(on.calls.some(([t]) => t.startsWith("INSERT INTO bots"))).toBe(true);
    const off = fakeDb();
    await saveOperator(off.query, "s1", null, []);
    expect(off.calls.some(([t]) => t.startsWith("INSERT INTO bots"))).toBe(false);
  });

  it("the PA acts only on the owner's work and reaches the company through the chief of staff", () => {
    expect(OWNER_PA_INSTRUCTIONS).toContain("act only on your owner's own work");
    expect(OWNER_PA_INSTRUCTIONS).toContain("message from a shareholder");
    expect(OWNER_PA_INSTRUCTIONS).not.toMatch(/ROKCT/);
  });

  it("the PA coaches the owner's own money apart from the company's", () => {
    expect(OWNER_PA_INSTRUCTIONS).toContain("apart from the company's");
    expect(OWNER_PA_INSTRUCTIONS).toContain("emergency fund");
    expect(OWNER_PA_INSTRUCTIONS).toContain("Personal Development Plan on a Page");
    expect(OWNER_PA_INSTRUCTIONS).toContain("calculator");
  });
});
