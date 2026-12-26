import { describe, expect, it } from "vitest";
import { AssignError, assignedBlock, clearAssignment, clearAssignmentsOf, listAssignments, parseAssignment, saveAssignment, signInAllowed, withAssignedBlock } from "./assigned-people.js";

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

  it("somebody taken off the business: their Sticks work with nobody, everybody else's stay (agent queue item 514)", async () => {
    const kept = [
      { bot_id: "naledi", person: "sipho", space_id: "s1" }, { bot_id: "max", person: "sipho", space_id: "s1" },
      { bot_id: "thandi", person: "ann", space_id: "s1" }, { bot_id: "lebo", person: "sipho", space_id: "s2" },
    ];
    const instructions: Record<string, string> = Object.fromEntries(kept.map((k) => [k.bot_id, withAssignedBlock("Be helpful.", assignedBlock("pa", k.person))]));
    const query = async (text: string, values: unknown[] = []) => {
      if (text.startsWith("SELECT bot_id FROM sticks_assignments")) return kept.filter((k) => k.person === values[0] && (values[1] === null || k.space_id === values[1]));
      if (text.startsWith("DELETE FROM sticks_assignments")) kept.splice(kept.findIndex((k) => k.bot_id === values[0]), 1);
      if (text.startsWith("SELECT instructions")) return [{ instructions: instructions[values[0] as string] }];
      if (text.startsWith("UPDATE bots SET instructions")) instructions[values[1] as string] = values[0] as string;
      return [];
    };
    expect(await clearAssignmentsOf(query, "sipho", "s1")).toEqual(["naledi", "max"]);
    expect(kept.map((k) => k.bot_id)).toEqual(["thandi", "lebo"]);
    expect(instructions.naledi).toBe("Be helpful.");
    expect(instructions.thandi).toContain("ann's PA");
    expect(await clearAssignmentsOf(query, "sipho")).toEqual(["lebo"]);
    expect(await clearAssignmentsOf(query, "nobody", "s1")).toEqual([]);
  });

  it("lists who works with which Stick, by the Stick's name too", async () => {
    const query = async (text: string, values: unknown[] = []) => {
      if (text.startsWith("CREATE TABLE")) return [];
      expect(text).toContain("b.name FROM sticks_assignments");
      expect(values).toEqual(["s1"]);
      return [{ bot_id: "b1", space_id: "s1", person: "sipho", person_name: "Sipho Dube", kind: "pa", credit_cap: 0.2, name: "Naledi" }];
    };
    expect(await listAssignments(query, "s1")).toEqual([
      { botId: "b1", botName: "Naledi", spaceId: "s1", person: "sipho", personName: "Sipho Dube", kind: "pa", creditCap: 0.2 },
    ]);
  });

  it("leaves the rest of the instructions alone", () => {
    expect(withAssignedBlock("Keep it short.", null)).toBe("Keep it short.");
    expect(withAssignedBlock(withAssignedBlock("Keep it short.", assignedBlock("pa", "N")), null)).toBe("Keep it short.");
  });
});
