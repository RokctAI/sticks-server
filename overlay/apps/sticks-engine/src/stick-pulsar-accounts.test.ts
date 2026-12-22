import { describe, expect, it } from "vitest";
import { saveStickToken, seal, stickToken, unseal } from "./stick-pulsar-accounts.js";

function db() {
  const rows = new Map<string, { sealed: string }>();
  return async (sql: string, p: unknown[] = []): Promise<unknown[]> => {
    if (sql.startsWith("CREATE")) return [];
    if (sql.startsWith("INSERT")) { rows.set(p[0] as string, { sealed: p[2] as string }); return []; }
    const r = rows.get(p[0] as string); return r ? [r] : [];
  };
}

describe("stick pulsar accounts", () => {
  it("seals so the stored value is not the token", () => {
    const s = seal("stk_abc", "secret");
    expect(s).not.toContain("stk_abc");
    expect(unseal(s, "secret")).toBe("stk_abc");
    expect(() => unseal(s, "other")).toThrow();
  });
  it("keeps the Stick's token, and reads it back only with the same engine secret", async () => {
    const q = db();
    await saveStickToken(q, "lebo", "lebo@sticks.local", "stk_new", "secret");
    expect(await stickToken(q, "lebo", "secret")).toBe("stk_new");
    // A changed engine secret means the token can't be opened: no account, not an error.
    expect(await stickToken(q, "lebo", "different")).toBeUndefined();
    expect(await stickToken(q, "nobody", "secret")).toBeUndefined();
  });
});
