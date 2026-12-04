import { describe, expect, it } from "vitest";
import { DEFAULT_BLOCK, MAX_INSTRUCTIONS } from "./first-boot.js";
import { ROLE_PACKS, ROLE_STANCE } from "./role-packs.generated.js";
import { applyRoleBlock, applyRoleTraining, parseRoles, ROLE_END, ROLE_START, roleBlock } from "./role-training.js";

// core pulsar/pulsar/role_catalogue.py CATALOGUE (core#1825). Every standard role must ship with training.
const CATALOGUE = [
  "System Manager", "Viewer", "Auditor", "Employee Self Service", "Company User", "Stick", "Sticks Admin",
  "Accounts User", "Accounts Manager", "Sales User", "Sales Manager", "Sales Master Manager", "Seller", "Shop Manager",
  "Purchase User", "Purchase Manager", "Purchase Master Manager", "Stock User", "Stock Manager", "Item Manager",
  "Delivery User", "Delivery Manager", "HR User", "HR Manager", "Employee", "Projects User", "Projects Manager",
  "Manufacturing User", "Manufacturing Manager", "Maintenance User", "Maintenance Manager", "Quality Manager", "Website Manager",
];

describe("role packs", () => {
  it("cover every standard role, each with push-back rules", () => {
    for (const role of CATALOGUE) {
      expect(ROLE_PACKS[role], role).toBeTruthy();
      expect(ROLE_PACKS[role], role).toMatch(/Push back when/);
    }
  });
  it("make every Stick hold its ground and use the calculator", () => {
    expect(ROLE_STANCE).toMatch(/Pressure is not a new fact/);
    expect(ROLE_STANCE).toMatch(/calculate tool/);
  });
  it("fit in the instructions with the default block for any two roles", () => {
    for (const a of CATALOGUE) for (const b of CATALOGUE) {
      const text = applyRoleBlock(DEFAULT_BLOCK, roleBlock([a, b]));
      // Leave at least 6,000 characters for the owner's own instructions.
      expect(text.length, `${a} + ${b}`).toBeLessThan(MAX_INSTRUCTIONS - 6000);
    }
  });
});

describe("role block", () => {
  it("parses a list or a comma string", () => {
    expect(parseRoles("Accounts User, Sales User,Accounts User")).toEqual(["Accounts User", "Sales User"]);
    expect(parseRoles(["HR User", 3, ""])).toEqual(["HR User"]);
    expect(parseRoles(undefined)).toEqual([]);
  });
  it("gives a tenant's own role the stance only", () => {
    const b = roleBlock(["Braai Master"]);
    expect(b).toContain(ROLE_STANCE);
    expect(b).toMatch(/No ready-made training for Braai Master/);
  });
  it("is idempotent and replaces an old block without touching the rest", () => {
    const once = applyRoleBlock("Be kind.", roleBlock(["Sales User"]));
    expect(applyRoleBlock(once, roleBlock(["Sales User"]))).toBe(once);
    const swapped = applyRoleBlock(once, roleBlock(["HR User"]));
    expect(swapped.startsWith("Be kind.")).toBe(true);
    expect(swapped).toContain(ROLE_PACKS["HR User"]);
    expect(swapped).not.toContain(ROLE_PACKS["Sales User"]);
    expect(swapped.split(ROLE_START).length).toBe(2);
    expect(swapped.split(ROLE_END).length).toBe(2);
  });
});

describe("applyRoleTraining", () => {
  const fake = (instructions: string | null, updates = 1) => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const query = async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      if (sql.startsWith("SELECT")) return instructions === null ? [] : [{ instructions }];
      return Array.from({ length: updates }, () => ({ id: "s1" }));
    };
    return { calls, query };
  };
  it("writes the block guarded by the read value", async () => {
    const f = fake("Hello");
    expect(await applyRoleTraining(f.query, "s1", "Accounts User")).toBe("applied");
    const update = f.calls[1]!;
    expect(String(update.params[1])).toContain(ROLE_PACKS["Accounts User"]);
    expect(update.params[2]).toBe("Hello");
  });
  it("reports unknown Sticks, unchanged blocks and concurrent edits", async () => {
    expect(await applyRoleTraining(fake(null).query, "s1", "Accounts User")).toBe("unknown_stick");
    const trained = applyRoleBlock("Hello", roleBlock(["Accounts User"])).trim();
    expect(await applyRoleTraining(fake(trained).query, "s1", "Accounts User")).toBe("unchanged");
    expect(await applyRoleTraining(fake("Hello", 0).query, "s1", "Accounts User")).toBe("edited_meanwhile");
  });
  it("leaves the instructions alone when the block would not fit", async () => {
    expect(await applyRoleTraining(fake("x".repeat(MAX_INSTRUCTIONS - 100)).query, "s1", "Accounts User")).toBe("too_long");
  });
});
