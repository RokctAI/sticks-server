import { describe, expect, it } from "vitest";
import { closeOnboardingSession, openOnboardingSession, sessionByKey, sessionToolPaths, setSessionStick, validSessionKey } from "./onboarding-sessions.js";

function fakeDb() {
  const rows = new Map<string, { token: string; stick_id: string | null }>();
  const query = async (sql: string, v: unknown[] = []) => {
    if (sql.startsWith("CREATE")) return [];
    if (sql.startsWith("SELECT key")) return [...rows].filter(([, r]) => r.token === v[0]).map(([key]) => ({ key }));
    if (sql.startsWith("INSERT")) rows.set(String(v[0]), { token: String(v[1]), stick_id: null });
    if (sql.startsWith("UPDATE")) rows.get(String(v[0]))!.stick_id = String(v[1]);
    if (sql.startsWith("SELECT token")) return rows.has(String(v[0])) ? [rows.get(String(v[0]))] : [];
    if (sql.startsWith("DELETE")) rows.delete(String(v[0]));
    return [];
  };
  return { rows, query };
}

describe("onboarding sessions in the hub's engine", () => {
  it("gives each signup its own key and token, and the same key for a token seen again", async () => {
    const db = fakeDb();
    const a = await openOnboardingSession(db.query, "tok-a");
    const b = await openOnboardingSession(db.query, "tok-b");
    expect(validSessionKey(a)).toBe(true);
    expect(a).not.toBe(b);
    expect(await openOnboardingSession(db.query, "tok-a")).toBe(a);
    await setSessionStick(db.query, a, "stick-a");
    expect(await sessionByKey(db.query, a)).toEqual({ token: "tok-a", stickId: "stick-a" });
    expect(await sessionByKey(db.query, b)).toEqual({ token: "tok-b", stickId: undefined });
  });

  it("forgets a closed session and refuses a bad key", async () => {
    const db = fakeDb();
    const a = await openOnboardingSession(db.query, "tok");
    await closeOnboardingSession(db.query, a);
    expect(await sessionByKey(db.query, a)).toBeUndefined();
    expect(await sessionByKey(db.query, "short")).toBeUndefined();
  });

  it("puts the key in each tool path", () => {
    expect(sessionToolPaths("k".repeat(32)).finish).toBe(`/internal/onboarding/s/${"k".repeat(32)}/finish`);
  });

  it("refuses a missing token", async () => {
    await expect(openOnboardingSession(fakeDb().query, "")).rejects.toThrow();
  });
});
