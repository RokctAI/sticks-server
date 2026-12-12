import { describe, expect, it } from "vitest";
import type { SqlQuery } from "./plugin-draft-store.js";
import { holdsOrgAdminRole, mayActForStick, pulsarNameOf, signedPersonOf } from "./stick-access.js";

// Sessions, members, assignments and guests in memory. Each query is answered by what it asks for.
function fakeDb(opts: { guest?: boolean; assigned?: Array<{ bot: string; person: string }>; expired?: boolean } = {}) {
  const now = new Date("2026-12-11T10:00:00Z");
  const session = { token: "tok", userId: "acme/Thandi", expiresAt: opts.expired ? new Date("2026-12-01") : new Date("2026-12-20") };
  const members = [
    { userId: "acme/Thandi", organizationId: "org-acme", role: "member" },
    { userId: "acme/Boss", organizationId: "org-acme", role: "owner" },
    { userId: "acme/Lerato", organizationId: "org-acme", role: "member" },
  ];
  const query: SqlQuery = async (sql, v = []) => {
    if (sql.startsWith("CREATE")) return [];
    if (sql.includes("JOIN sticks_guest")) return opts.guest ? [{}] : [];
    if (sql.includes("sticks_assignments")) return (opts.assigned ?? []).filter((a) => a.bot === v[0] && a.person === v[1]).map(() => ({}));
    if (sql.includes("FROM session se JOIN member m") && sql.includes('m."organizationId" = $3')) {
      if (v[0] !== session.token || session.expiresAt <= (v[1] as Date)) return [];
      return members.filter((m) => m.userId === session.userId && m.organizationId === v[2]).map((m) => ({ uid: m.userId, role: m.role }));
    }
    if (sql.includes("ORDER BY m.\"createdAt\"")) {
      if (v[0] !== session.token || session.expiresAt <= (v[1] as Date)) return [];
      return members.filter((m) => m.userId === session.userId).map((m) => ({ uid: m.userId, org: m.organizationId, role: m.role }));
    }
    return [];
  };
  return { query, now };
}

describe("who may act for a Stick", () => {
  const stick = { id: "stick-1", org: "org-acme" };

  it("reads the Pulsar name and the admin role", () => {
    expect(pulsarNameOf("acme/Thandi")).toBe("Thandi");
    expect(pulsarNameOf("Administrator")).toBe("Administrator");
    expect(holdsOrgAdminRole("owner")).toBe(true);
    expect(holdsOrgAdminRole("member,admin")).toBe(true);
    expect(holdsOrgAdminRole("member")).toBe(false);
    expect(holdsOrgAdminRole(null)).toBe(false);
  });

  it("refuses a member who is not assigned to this Stick", async () => {
    const db = fakeDb();
    expect(await mayActForStick(db.query, "tok", stick, db.now)).toBe(false);
  });

  it("allows the person a Stick is assigned to, and only that Stick", async () => {
    const db = fakeDb({ assigned: [{ bot: "stick-1", person: "Thandi" }] });
    expect(await mayActForStick(db.query, "tok", stick, db.now)).toBe(true);
    expect(await mayActForStick(db.query, "tok", { id: "stick-2", org: "org-acme" }, db.now)).toBe(false);
  });

  it("allows the owner of the organization", async () => {
    const db = fakeDb();
    const boss = { query: db.query, now: db.now };
    // The owner's session: same fake, with the owner's token and user.
    const ownerQuery: SqlQuery = async (sql, v = []) => (sql.includes("FROM session se JOIN member m") ? [{ uid: "acme/Boss", role: "owner" }] : db.query(sql, v));
    expect(await mayActForStick(ownerQuery, "tok", stick, boss.now)).toBe(true);
  });

  it("refuses a session from another organization, an expired session, and no session", async () => {
    const db = fakeDb({ assigned: [{ bot: "stick-1", person: "Thandi" }] });
    expect(await mayActForStick(db.query, "tok", { id: "stick-1", org: "org-other" }, db.now)).toBe(false);
    expect(await mayActForStick(db.query, "nope", stick, db.now)).toBe(false);
    expect(await mayActForStick(db.query, undefined, stick, db.now)).toBe(false);
    const expired = fakeDb({ expired: true, assigned: [{ bot: "stick-1", person: "Thandi" }] });
    expect(await mayActForStick(expired.query, "tok", stick, expired.now)).toBe(false);
  });

  it("a guest is not a signed-in person", async () => {
    const guest = fakeDb({ guest: true });
    expect(await signedPersonOf(guest.query, "tok", guest.now)).toBeUndefined();
    const member = fakeDb();
    expect(await signedPersonOf(member.query, "tok", member.now)).toEqual({ userId: "acme/Thandi", org: "org-acme", role: "member" });
  });
});
