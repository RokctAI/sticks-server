import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Prisma's $queryRawUnsafe runs ONE statement. Two in one string ("CREATE ...; ALTER ...") threw
// "reading 'map'" and stopped the boards pass and the boot credit settle (sticks-server #266, fixed in #272).
describe("SQL constants", () => {
  it("hold one statement each", () => {
    const dir = dirname(fileURLToPath(import.meta.url));
    const bad: string[] = [];
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".ts") && !n.endsWith(".test.ts"))) {
      for (const m of readFileSync(join(dir, f), "utf8").matchAll(/_SQL = `([^`]*)`/g)) {
        const body = m[1]!.replace(/'[^']*'/g, "").replace(/\bDO \$\$[\s\S]*\$\$/, "DO").trim().replace(/;$/, "");
        if (body.includes(";")) bad.push(`${f}: ${body.slice(0, 60)}`);
      }
    }
    expect(bad).toEqual([]);
  });
});
