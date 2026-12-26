import { beforeEach, describe, expect, it } from "vitest";
import { AccountDeleteRefused, deleteEngineAccount, leaveEngine } from "./account-delete.js";
import { engineUserId, loadTenants } from "./tenants.js";

const APPS = [
  { spaceId: "s1", connectorId: "composio", provider: "github", providerRef: "acct_1" },
  { spaceId: "s1", connectorId: "composio", provider: "notion", providerRef: "notion" },
];

function db(opts: { exists?: boolean; fkBlocks?: boolean; apps?: unknown[]; made?: boolean } = {}) {
  const calls: Array<{ sql: string; values: unknown[] }> = [];
  const query = async (sql: string, values: unknown[] = []) => {
    calls.push({ sql, values });
    if (sql.startsWith("SELECT 1 FROM \"user\"")) return opts.exists === false ? [] : [{}];
    if (sql.includes("FROM connections") && sql.startsWith("SELECT")) return opts.apps ?? [];
    if (sql.startsWith("SELECT 1 FROM bots")) return opts.made ? [{}] : [];
    if (sql.startsWith("DELETE FROM \"user\"") && opts.fkBlocks) throw new Error("foreign key");
    return [];
  };
  return { calls, query };
}

beforeEach(async () => void (await loadTenants(db().query))); // no name had a deleted account yet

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
    expect(d.calls.filter((c) => !c.sql.includes("sticks_")).at(-1)!.sql).toContain('UPDATE "user"');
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
    expect(d.calls.slice(0, rowsGone).some((c) => c.sql.startsWith('DELETE FROM "user"'))).toBe(true);
    const who = { spaceId: "s1", userId: "acme/jo", connectorId: "composio" };
    expect(jobs).toEqual([
      { name: "connection.cleanup", payload: { ...who, provider: "github", ref: "acct_1" } },
      { name: "connection.cleanup", payload: { ...who, provider: "notion" } },
    ]);
    const broken = async () => { throw new Error("queue down"); };
    expect(await deleteEngineAccount(db({ apps: APPS }).query, { userPrefix: "acme", legacy: false, platform: false }, "jo", broken)).toEqual({ deleted: true, emptied: false });
  });

  it("gives whoever has the name next an id of their own, also when the first try stopped half way", async () => {
    const acme = { userPrefix: "acme", legacy: false, platform: false };
    const ids = () => [engineUserId(acme, "jo"), engineUserId({ ...acme, userPrefix: "globex" }, "jo"), engineUserId(acme, "bo")];
    expect(ids()).toEqual(["acme/jo", "globex/jo", "acme/bo"]);
    await deleteEngineAccount(db().query, acme, "jo");
    expect(ids()).toEqual(["acme/#1/jo", "globex/jo", "acme/bo"]);
    await deleteEngineAccount(db({ exists: false }).query, acme, "jo"); // asked twice, and nothing is left
    expect(ids()[0]).toBe("acme/#1/jo");
    await deleteEngineAccount(db({ exists: false, made: true }).query, acme, "bo"); // the row went, then the engine stopped
    expect(ids()[2]).toBe("acme/#1/bo");
    const plain = { userPrefix: "acme", legacy: true, platform: false };
    await deleteEngineAccount(db().query, plain, "jo");
    expect(engineUserId(plain, "jo")).toBe("#1/jo");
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

describe("leaving a business (agent queue item 454)", () => {
  const acme = { userPrefix: "acme", legacy: false, platform: false };

  it("ends the sessions and the place, and keeps the person's row, chats and connected apps", async () => {
    const d = db({ apps: APPS });
    expect(await leaveEngine(d.query, acme, "jo", false)).toBe("acme/jo");
    expect(d.calls.map((c) => c.sql.split(" WHERE")[0])).toEqual(
      ["session", "member", "space_members", "sticks_guest", "sticks_platform_caller", "sticks_teach_tokens"].map((t) => `DELETE FROM ${t}`),
    );
    expect(d.calls.every((c) => c.values[0] === "acme/jo")).toBe(true);
  });

  it("with apps, what they connected goes too and is ended at the provider", async () => {
    const d = db({ apps: APPS });
    const ended: string[] = [];
    await leaveEngine(d.query, acme, "jo", true, async (job) => ended.push(job.name));
    const sqls = d.calls.map((c) => c.sql.split(" WHERE")[0]);
    expect(sqls).toContain("DELETE FROM connections");
    expect(sqls).toContain("DELETE FROM secrets");
    expect(sqls.some((s) => s!.includes('"user"'))).toBe(false);
    expect(ended).toEqual(["connection.cleanup", "connection.cleanup"]);
  });

  it("never puts the platform's own administrator out, nor somebody of another tenant", async () => {
    const d = db();
    await expect(leaveEngine(d.query, { userPrefix: "hub", legacy: true, platform: true }, "Administrator", true)).rejects.toBeInstanceOf(AccountDeleteRefused);
    await expect(leaveEngine(d.query, acme, "globex/jo", true)).rejects.toBeInstanceOf(AccountDeleteRefused);
    expect(d.calls).toEqual([]);
  });
});
