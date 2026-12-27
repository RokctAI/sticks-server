import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("Sticks' notes (queue item 338)", () => {
  it("no code of ours reads a note's words with plain SQL: they are encrypted, stick-notes.ts reads them", () => {
    const src = dirname(fileURLToPath(import.meta.url));
    const plain = /SELECT[^`]*\bcontent\b[^`]*?\bFROM memory_documents\b/;
    expect(plain.test("SELECT content FROM memory_documents WHERE 1 = 1")).toBe(true);
    const files = readdirSync(src).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
    expect(files.filter((f) => plain.test(readFileSync(join(src, f), "utf8")))).toEqual([]);
  });
});
