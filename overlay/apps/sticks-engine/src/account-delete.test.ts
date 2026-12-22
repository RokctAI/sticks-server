import { describe, expect, it } from "vitest";
import { AccountDeleteRefused, deleteEngineAccount } from "./account-delete.js";

const APPS = [
  { spaceId: "s1", connectorId: "composio", provider: "github", providerRef: "acct_1" },
  { spaceId: "s1", connectorId: "composio", provider: "notion", providerRef: "notion" },
];

function db(opts: { exists?: boolean; fkBlocks?: boolean; apps?: unknown[] } = {}) {
  const calls: Array<{ sql: string; values: unknown[] }> = [];
  const query = async (sql: string, values: unknown[] = []) => {
    calls.push({ sql, values });
    if (sql.startsWith("SELECT 1 FROM \"user\"")) return opts.exists === false ? [] : [{}];
    if (sql.includes("FROM connections") && sql.startsWith("SELECT")) return opts.apps ?? [];
    if (sql.startsWith("DELETE FROM \"user\"") && opts.fkBlocks) throw new Error("foreign key");
    return [];
  };
  return { calls, query };
}

describe("delete account in the engine (Ray 2026-12-12)", () => {
  it("drops sessions, memberships, guest marker, sign-in accounts and the user row", async () => {
    const d = db();
    expect(await deleteEngineAccount(d.query, { userPrefix: "acme", legacy: false, platform: false }, "jo@acme.com")).toEqual({ deleted: true, emptied: false });
    const sqls = d.calls.map((c) => c.sql.split(" WHERE")[0]);
    for (const t of ["DELETE FROM session", "DELETE FROM member", "DELETE FROM space_members", "DELETE FROM sticks_guest", "DELETE FROM sticks_platform_caller", "DELETE FROM account", "DELETE FROM connections", "DELETE FROM model_oauth_sessions", 'DELETE FROM "user"']) {
      expect(sqls).toContain(t);
    }
    expect(d.calls.every((c) => c.values.length === 0 || c.values[0] === "acme/jo@acme.com")).toBe(true);
  });

  it("empties the user row when other rows still name it", async () => {
    const d = db({ fkBlocks: true });
    expect(await deleteEngineAccount(d.query, { userPrefix: "acme", legacy: false, platform: false }, "jo")).toEqual({ deleted: false, emptied: true });
    expect(d.calls.at(-1)!.sql).toContain('UPDATE "user"');
    expect(d.calls.map((c) => c.sql)).toContain('DELETE FROM secrets WHERE "userId" = $1');
  });

  it("asks for each access to be ended at the provider once the rows are gone, and a queue that fails stops nothing", async () => {
    const d = db({ apps: APPS });
    const jobs: Array<{ name: string; payload: unknown }> = [];
    let rowsGone = 0;
    await deleteEngineAccount(d.query, { userPrefix: "acme", legacy: false, platform: false }, "jo", async (job) => {
      rowsGone ||= d.calls.length;
      jobs.push({ name: job.name, payload: job.payload });
    });
    expect(d.calls[rowsGone - 1]!.sql).toContain('DELETE FROM "user"');
    const who = { spaceId: "s1", userId: "acme/jo", connectorId: "composio" };
    expect(jobs).toEqual([
      { name: "connection.cleanup", payload: { ...who, provider: "github", ref: "acct_1" } },
      { name: "connection.cleanup", payload: { ...who, provider: "notion" } },
    ]);
    const broken = async () => { throw new Error("queue down"); };
    expect(await deleteEngineAccount(db({ apps: APPS }).query, { userPrefix: "acme", legacy: false, platform: false }, "jo", broken)).toEqual({ deleted: true, emptied: false });
  });

  it("refuses the hub admin and user names with a slash; a missing user is a no-op", async () => {
    await expect(deleteEngineAccount(db().query, { userPrefix: "hub", legacy: false, platform: true }, "Administrator")).rejects.toBeInstanceOf(AccountDeleteRefused);
    // The platform's own tenant is found by its flag, not its name: renamed, its Administrator is still kept; a tenant
    // merely named like the hub is not the platform's.
    await expect(deleteEngineAccount(db().query, { userPrefix: "sticks-platforms", legacy: false, platform: true }, "Administrator")).rejects.toBeInstanceOf(AccountDeleteRefused);
    expect(await deleteEngineAccount(db().query, { userPrefix: "hub", legacy: false, platform: false }, "Administrator")).toEqual({ deleted: true, emptied: false });
    await expect(deleteEngineAccount(db().query, { userPrefix: "acme", legacy: false, platform: false }, "a/b")).rejects.toBeInstanceOf(AccountDeleteRefused);
    expect(await deleteEngineAccount(db({ exists: false }).query, { userPrefix: "acme", legacy: false, platform: false }, "x")).toEqual({ deleted: false, emptied: false });
  });
});
