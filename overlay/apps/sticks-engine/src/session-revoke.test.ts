import { describe, expect, it } from "vitest";
import { bearerIs, revokeSessions, SessionRevokeError } from "./session-revoke.js";

describe("session revoke (breach containment)", () => {
  it("deletes every session of one user", async () => {
    const seen: Array<{ sql: string; args: unknown[] }> = [];
    const query = (async (sql: string, args: unknown[] = []) => {
      seen.push({ sql, args });
      return [{ token: "a" }, { token: "b" }];
    }) as never;
    await expect(revokeSessions(query, { user: " u-42 " })).resolves.toBe(2);
    expect(seen[0]!.sql).toContain('WHERE "userId" = $1');
    expect(seen[0]!.args).toEqual(["u-42"]);
  });

  it("deletes one session by token", async () => {
    const query = (async () => [{ token: "c" }]) as never;
    await expect(revokeSessions(query, { token: "tok" })).resolves.toBe(1);
  });

  it("refuses a request that names both or neither", async () => {
    const query = (async () => []) as never;
    await expect(revokeSessions(query, {})).rejects.toBeInstanceOf(SessionRevokeError);
    await expect(revokeSessions(query, { user: "u", token: "t" })).rejects.toBeInstanceOf(SessionRevokeError);
  });

  it("checks the engine secret as a bearer, and fails closed without one", () => {
    expect(bearerIs("Bearer abc", "abc")).toBe(true);
    expect(bearerIs("Bearer abd", "abc")).toBe(false);
    expect(bearerIs(undefined, "abc")).toBe(false);
    expect(bearerIs("Bearer ", undefined)).toBe(false);
  });
});
