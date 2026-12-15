import { describe, expect, it } from "vitest";
import { revokeCaller } from "./caller-keys.js";

describe("revokeCaller (breach containment)", () => {
  it("deletes the one caller's key row and reports whether it existed", async () => {
    const calls: Array<{ sql: string; args: unknown[] }> = [];
    const query = (async (sql: string, args: unknown[] = []) => {
      calls.push({ sql, args });
      return sql.startsWith("DELETE") ? [{ name: "acme-docker" }] : [];
    }) as never;
    await expect(revokeCaller(query, "acme-docker")).resolves.toBe(true);
    const del = calls.find((c) => c.sql.startsWith("DELETE FROM sticks_callers"));
    expect(del?.args).toEqual(["acme-docker"]);
  });

  it("returns false for an unknown caller", async () => {
    const query = (async () => []) as never;
    await expect(revokeCaller(query, "nobody")).resolves.toBe(false);
  });

  it("refuses a malformed name before touching the database", async () => {
    const query = (async () => { throw new Error("should not run"); }) as never;
    await expect(revokeCaller(query, "bad name; drop")).rejects.toMatchObject({ status: 400 });
  });
});
