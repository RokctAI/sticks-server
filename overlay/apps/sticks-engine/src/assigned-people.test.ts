import { describe, expect, it } from "vitest";
import { AssignError, assignedBlock, clearAssignment, parseAssignment, saveAssignment, signInAllowed, withAssignedBlock } from "./assigned-people.js";

function fakeDb(instructions = "Be helpful.") {
  let ins = instructions;
  const rows: unknown[][] = [];
  const query = async (text: string, values: unknown[] = []) => {
    if (text.startsWith("CREATE TABLE")) return [];
    if (text.startsWith("INSERT INTO sticks_assignments") || text.startsWith("DELETE FROM sticks_assignments")) {
      rows.push(values);
      return [];
    }
    if (text.startsWith("SELECT instructions")) return [{ instructions: ins }];
    if (text.startsWith("UPDATE bots SET instructions")) {
      ins = values[0] as string;
      return [];
    }
    throw new Error(`unexpected query: ${text}`);
  };
  return { query, rows, instructions: () => ins };
}

describe("a Stick assigned to a person (Ray 2026-12-06)", () => {
  it("only the owner, admins and people with an assigned Stick sign in", () => {
    expect(signInAllowed("owner", false)).toBe(true);
    expect(signInAllowed("admin", false)).toBe(true);
    expect(signInAllowed("member", false)).toBe(false);
    expect(signInAllowed("member", true)).toBe(true);
  });

  it("a junior drafts and never submits; a PA does no core work", () => {
    expect(assignedBlock("junior", "Naledi")).toContain("never finalise, submit or send");
    expect(assignedBlock("junior", "Naledi")).toContain("Naledi's name as the one who signed it off");
    expect(assignedBlock("pa", "Naledi")).toContain("no core work");
    for (const k of ["junior", "pa"] as const) {
      const b = assignedBlock(k, "Naledi");
      expect(b).toContain("never use Naledi's");
      expect(b).toContain("still need the owner's approval");
    }
  });

  it("checks the request", () => {
    expect(() => parseAssignment({ person: "naledi@acme.co.za", person_name: "Naledi", kind: "boss" })).toThrow(AssignError);
    expect(() => parseAssignment({ person: "a/b", person_name: "Naledi", kind: "pa" })).toThrow(AssignError);
    expect(() => parseAssignment({ person: "n", person_name: "Naledi", kind: "pa", credit_cap: 1.5 })).toThrow(AssignError);
    expect(parseAssignment({ person: "n", person_name: "Naledi", kind: "pa", credit_cap: 0.2 }).creditCap).toBe(0.2);
  });

  it("assigning writes one block, reassigning replaces it, unassigning removes it", async () => {
    const db = fakeDb();
    await saveAssignment(db.query, "s1", "thandi", { person: "n", person_name: "Naledi", kind: "junior" });
    expect(db.instructions()).toContain("Naledi's junior");
    await saveAssignment(db.query, "s1", "thandi", { person: "n", person_name: "Naledi", kind: "pa" });
    expect(db.instructions()).toContain("Naledi's PA");
    expect(db.instructions()).not.toContain("junior");
    await clearAssignment(db.query, "thandi");
    expect(db.instructions()).toBe("Be helpful.");
  });

  it("leaves the rest of the instructions alone", () => {
    expect(withAssignedBlock("Keep it short.", null)).toBe("Keep it short.");
    expect(withAssignedBlock(withAssignedBlock("Keep it short.", assignedBlock("pa", "N")), null)).toBe("Keep it short.");
  });
});
