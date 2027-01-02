import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { REST } from "./chat-rest.js";
import { NOBODYS, OTHER_ROWS, TENANT_TABLES } from "./tenant-leave.js";
import { SCOPES } from "./tenant-rename.js";

// Agent queue item 1098 (c): a table of ours that nothing erases when a business leaves is found here, not by a customer.
const here = fileURLToPath(new URL(".", import.meta.url));
const TIED = [...Object.keys(SCOPES), "tenant", "site"];

/** Every sticks_ table this folder makes, with the names in its columns. */
function ourTables(): Map<string, string> {
  const out = new Map<string, string>();
  for (const file of readdirSync(here, { recursive: true, encoding: "utf8" })) {
    if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;
    const text = readFileSync(`${here}/${file}`, "utf8");
    for (const m of text.matchAll(/CREATE TABLE IF NOT EXISTS (sticks_\w+)\s*\(/g)) {
      let end = m.index + m[0].length;
      for (let open = 1; open > 0; end++) open += text[end] === "(" ? 1 : text[end] === ")" ? -1 : 0;
      out.set(m[1]!, `${out.get(m[1]!) ?? ""}, ${text.slice(m.index + m[0].length, end)}`);
    }
    for (const m of text.matchAll(/ALTER TABLE (sticks_\w+) ADD COLUMN (?:IF NOT EXISTS )?([^`;]*)/g)) out.set(m[1]!, `${out.get(m[1]!) ?? ""}, ${m[2]!}`);
  }
  return out;
}

describe("what a business that leaves takes along (agent queue item 1098)", () => {
  const tables = ourTables();
  const listed = [...OTHER_ROWS.map((o) => o.table), ...Object.keys(NOBODYS), ...TENANT_TABLES];

  it("knows of every table of ours whose rows are a business's own", () => {
    expect(tables.size).toBeGreaterThan(100);
    const unknown = [...tables].filter(([table, columns]) => !listed.includes(table) && !TIED.some((c) => new RegExp(`(^|[\\s,"])${c}"?\\s+text`, "i").test(columns)));
    expect(unknown.map(([table]) => table), "add it to OTHER_ROWS (whose rows go) or NOBODYS (why they stay) in tenant-leave.ts").toEqual([]);
  });

  it("names no table that is gone, and none twice", () => {
    expect(listed.filter((t) => !tables.has(t))).toEqual([]);
    expect(new Set(listed).size).toBe(listed.length);
    expect(REST.map((r) => r.table).filter((t) => !tables.has(t))).toEqual([]);
  });
});
