// Every INSERT INTO bots in the overlay must name real columns of the pinned upstream bots table. The other
// tests use a fake database, which once hid a stale insert (workspaceId and title, renamed and dropped upstream).
// The build copies the overlay onto the pinned upstream checkout, so the Prisma schema is read from there.
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const schemaPath = join(here, "../../../packages/db/prisma/schema.prisma");

const SCALARS = new Set(["String", "Int", "BigInt", "Float", "Decimal", "Boolean", "DateTime", "Json", "Bytes"]);

/** Column names of model Bot: field names, or the @map name when a field has one. Relation fields are skipped. */
export function botColumns(schema: string): Set<string> {
  const body = schema.match(/^model Bot \{([\s\S]*?)^\}/m)?.[1] ?? "";
  const cols = new Set<string>();
  for (const line of body.split("\n")) {
    const m = line.match(/^\s+(\w+)\s+(\w+)(\[\])?\??(.*)$/);
    // Skip relations: a field with @relation, or a list of another model. Scalar lists (String[]) are columns.
    if (!m || line.includes("@relation") || (m[3] && !SCALARS.has(m[2]!))) continue;
    const mapped = m[4]!.match(/@map\("([^"]+)"\)/);
    cols.add(mapped ? mapped[1]! : m[1]!);
  }
  return cols;
}

/** The column lists of every INSERT INTO bots in a source text. */
export function botInserts(source: string): string[][] {
  return [...source.matchAll(/INSERT INTO bots \(([^)]*)\)/g)].map((m) => m[1]!.split(",").map((c) => c.trim().replace(/"/g, "")));
}

describe("bots inserts match the pinned schema", () => {
  const columns = botColumns(readFileSync(schemaPath, "utf8"));

  it("reads the Bot model", () => {
    expect(columns.has("spaceId")).toBe(true);
    expect(columns.has("spawnKey")).toBe(true);
  });

  const files = readdirSync(here).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
  for (const file of files) {
    for (const cols of botInserts(readFileSync(join(here, file), "utf8"))) {
      it(`${file}: ${cols.join(", ")}`, () => {
        expect(cols.filter((c) => !columns.has(c))).toEqual([]);
      });
    }
  }
});
