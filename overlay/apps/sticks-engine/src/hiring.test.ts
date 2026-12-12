import { describe, expect, it } from "vitest";
import { LEAD_SPAWN_KEY } from "./hub-lead-stick.js";
import { CHIEF_HIRING, HIRE_GENDER, ensureHiringRule, HIRE_TOOL, hiringKind, HR_HIRING, OTHERS_HIRING, withHiring } from "./hiring.js";

type Bot = { id: string; spawnKey: string | null; description: string | null; instructions: string | null; disabledBuiltinTools: string[] | null; parentBotId?: string | null };

function fakeDb(bots: Bot[]) {
  const updates = new Map<string, unknown[]>();
  const query = async (text: string, values: unknown[] = []) => {
    if (text.includes("FROM bots")) return bots;
    if (text.startsWith("UPDATE bots")) {
      updates.set(values[0] as string, values);
      return [];
    }
    throw new Error(`unexpected query: ${text}`);
  };
  return { query, updates };
}

describe("hiring goes through the chief of staff (Ray 2026-12-10)", () => {
  it("knows the chief of staff, HR and everyone else", () => {
    expect(hiringKind({ spawnKey: "chief-of-staff:b1", description: "" })).toBe("chief");
    expect(hiringKind({ spawnKey: LEAD_SPAWN_KEY, description: "" })).toBe("chief");
    expect(hiringKind({ spawnKey: null, description: "Chief of Staff · Accountant" })).toBe("chief");
    expect(hiringKind({ spawnKey: null, description: "HR" })).toBe("hr");
    expect(hiringKind({ spawnKey: null, description: "Human resources officer" })).toBe("hr");
    expect(hiringKind({ spawnKey: null, description: "Bookkeeper" })).toBe("other");
  });

  it("only the chief of staff and HR keep the tool that makes Sticks", async () => {
    const db = fakeDb([
      { id: "cos", spawnKey: "chief-of-staff:cos", description: null, instructions: "Lead.", disabledBuiltinTools: [HIRE_TOOL] },
      { id: "hr", spawnKey: null, description: "HR", instructions: "", disabledBuiltinTools: null },
      { id: "clerk", spawnKey: null, description: "Clerk", instructions: "File.", disabledBuiltinTools: ["shell"] },
    ]);
    expect(await ensureHiringRule(db.query)).toBe(3);
    expect(db.updates.get("cos")?.[2]).toEqual([]);
    expect(db.updates.get("cos")?.[1]).toBe(`Lead.\n\n${CHIEF_HIRING}`);
    expect(db.updates.get("hr")?.[1]).toBe(HR_HIRING);
    expect(db.updates.get("clerk")?.[2]).toEqual(["shell", HIRE_TOOL]);
    expect(db.updates.get("clerk")?.[1]).toBe(`File.\n\n${OTHERS_HIRING}`);
  });

  it("changes nothing the second time, and swaps the block when the role changes", async () => {
    const done = withHiring("File.", "other");
    const db = fakeDb([{ id: "clerk", spawnKey: null, description: "Clerk", instructions: done, disabledBuiltinTools: [HIRE_TOOL] }]);
    expect(await ensureHiringRule(db.query)).toBe(0);
    expect(withHiring(done, "hr")).toBe(`File.\n\n${HR_HIRING}`);
  });

  it("no Stick makes its own manager or another Stick that can hire", async () => {
    const db = fakeDb([
      { id: "cos", spawnKey: "chief-of-staff:cos", description: null, instructions: withHiring("", "chief"), disabledBuiltinTools: [] },
      { id: "hr", spawnKey: null, description: "HR", instructions: withHiring("", "hr"), disabledBuiltinTools: [], parentBotId: "cos" },
      { id: "hr2", spawnKey: null, description: "HR assistant", instructions: "", disabledBuiltinTools: [], parentBotId: "hr" },
      { id: "boss", spawnKey: null, description: "Chief of Staff", instructions: "", disabledBuiltinTools: [], parentBotId: "hr" },
    ]);
    expect(await ensureHiringRule(db.query)).toBe(2);
    expect(db.updates.has("hr")).toBe(false);
    expect(db.updates.get("hr2")?.[2]).toEqual([HIRE_TOOL]);
    expect(db.updates.get("boss")?.[2]).toEqual([HIRE_TOOL]);
  });

  it("leaves onboarding and lesson Sticks alone", async () => {
    const db = fakeDb([
      { id: "o", spawnKey: "sticks-onboarding:k", description: null, instructions: "x", disabledBuiltinTools: null },
      { id: "l", spawnKey: "lesson-host:1", description: null, instructions: "x", disabledBuiltinTools: null },
    ]);
    expect(await ensureHiringRule(db.query)).toBe(0);
  });
  it("tells both hirers to pick gender fairly and write the pronouns", () => {
    expect(CHIEF_HIRING).toContain(HIRE_GENDER);
    expect(HR_HIRING).toContain(HIRE_GENDER);
    expect(OTHERS_HIRING).not.toContain(HIRE_GENDER);
    expect(HIRE_GENDER).toContain("(He/him)");
  });
});
