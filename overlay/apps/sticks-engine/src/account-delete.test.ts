import { describe, expect, it } from "vitest";
import { AccountDeleteRefused, deleteEngineAccount } from "./account-delete.js";

function db(opts: { exists?: boolean; fkBlocks?: boolean } = {}) {
  const calls: Array<{ sql: string; values: unknown[] }> = [];
  const query = async (sql: string, values: unknown[] = []) => {
    calls.push({ sql, values });
    if (sql.startsWith("SELECT 1 FROM \"user\"")) return opts.exists === false ? [] : [{}];
    if (sql.startsWith("DELETE FROM \"user\"") && opts.fkBlocks) throw new Error("foreign key");
    return [];
  };
  return { calls, query };
}

describe("delete account in the engine (Ray 2026-12-12)", () => {
  it("drops sessions, memberships, guest marker, sign-in accounts and the user row", async () => {
    const d = db();
    expect(await deleteEngineAccount(d.query, { tenant: "acme", legacy: false }, "jo@acme.com")).toEqual({ deleted: true, emptied: false });
    const sqls = d.calls.map((c) => c.sql.split(" WHERE")[0]);
    for (const t of ["DELETE FROM session", "DELETE FROM member", "DELETE FROM space_members", "DELETE FROM sticks_guest", "DELETE FROM account", 'DELETE FROM "user"']) {
      expect(sqls).toContain(t);
    }
    expect(d.calls.every((c) => c.values.length === 0 || c.values[0] === "acme/jo@acme.com")).toBe(true);
  });

  it("empties the user row when other rows still name it", async () => {
    const d = db({ fkBlocks: true });
    expect(await deleteEngineAccount(d.query, { tenant: "acme", legacy: false }, "jo")).toEqual({ deleted: false, emptied: true });
    expect(d.calls.at(-1)!.sql).toContain('UPDATE "user"');
  });

  it("refuses the hub admin and user names with a slash; a missing user is a no-op", async () => {
    await expect(deleteEngineAccount(db().query, { tenant: "hub", legacy: false }, "Administrator")).rejects.toBeInstanceOf(AccountDeleteRefused);
    await expect(deleteEngineAccount(db().query, { tenant: "acme", legacy: false }, "a/b")).rejects.toBeInstanceOf(AccountDeleteRefused);
    expect(await deleteEngineAccount(db({ exists: false }).query, { tenant: "acme", legacy: false }, "x")).toEqual({ deleted: false, emptied: false });
  });
});
