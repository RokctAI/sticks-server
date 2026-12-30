import { describe, expect, it } from "vitest";
import {
  HUB_TEAM_SPACE_NAME,
  SENIOR_CHIEF_INSTRUCTIONS,
  SENIOR_CHIEF_ROLE,
  SENIOR_CHIEF_SPAWN_KEY,
  SENIOR_CHIEF_WORDS_NOW,
  ensureHubTeamSpace,
  ensureSeniorChiefOfStaff,
  hubTeamSpace,
  hubTeamSpaceFor,
  hubTeamSpaceOn,
} from "./hub-team.js";
import { LEAD_SPAWN_KEY } from "./hub-lead-stick.js";
import { RELIABILITY_ENGINEER_INSTRUCTIONS, RELIABILITY_ENGINEER_SPAWN_KEY, RELIABILITY_ENGINEER_WORDS_NOW, ensureReliabilityEngineer } from "./reliability-engineer-stick.js";
import { hiringKind } from "./hiring.js";

type Bot = { id: string; spaceId: string; userId: string; spawnKey: string; name?: string; description?: string; archivedAt?: Date | null };

/** A small stand-in database for the rows these helpers touch. */
function fakeDb() {
  const bots: Bot[] = [{ id: "lead", spaceId: "biz-space", userId: "hub/Administrator", spawnKey: LEAD_SPAWN_KEY, archivedAt: null }];
  const spaces: Array<{ id: string; organizationId: string; name: string; isDefault: boolean }> = [];
  const members: Array<{ spaceId: string; userId: string; role: string }> = [];
  const hubRows: Array<{ org_id: string; space_id: string }> = [];
  const query = async (text: string, p: unknown[] = []) => {
    const sql = text.replace(/\s+/g, " ").trim();
    if (sql.startsWith("CREATE TABLE")) return [];
    if (sql.startsWith("SELECT 1 FROM session s JOIN space_members")) {
      const user = p[0] === "tok-owner" ? "hub/Administrator" : p[0] === "tok-biz" ? "acme/Administrator" : undefined;
      return members.some((m) => m.userId === user && m.spaceId === p[1]) ? [{}] : [];
    }
    if (sql.startsWith("SELECT space_id FROM sticks_hub_team_space WHERE")) return hubRows.filter((r) => r.org_id === p[0]);
    if (sql.startsWith("SELECT space_id FROM sticks_hub_team_space")) return hubRows.slice(0, 1);
    if (sql.startsWith("INSERT INTO sticks_hub_team_space")) hubRows.push({ org_id: p[0] as string, space_id: p[1] as string });
    else if (sql.startsWith("INSERT INTO spaces")) spaces.push({ id: p[0] as string, organizationId: p[1] as string, name: p[2] as string, isDefault: false });
    else if (sql.startsWith("INSERT INTO space_members")) {
      if (!members.some((m) => m.spaceId === p[1] && m.userId === p[3])) members.push({ spaceId: p[1] as string, userId: p[3] as string, role: "owner" });
    } else if (sql.startsWith("SELECT id, \"spaceId\", \"userId\" FROM bots")) {
      return bots.filter((b) => b.spawnKey === p[0] && (p.length < 2 || b.spaceId === p[1]));
    } else if (sql.startsWith("INSERT INTO bots")) {
      bots.push({ id: p[0] as string, spaceId: p[1] as string, userId: p[2] as string, name: p[3] as string, description: p[4] as string, spawnKey: p[7] as string, archivedAt: null });
    } else if (sql.startsWith('UPDATE bots SET "archivedAt"')) {
      for (const b of bots) if (b.spawnKey === p[0] && b.spaceId !== p[1] && !b.archivedAt) b.archivedAt = p[2] as Date;
    }
    return [];
  };
  return { query, bots, spaces, members, hubRows };
}

describe("hub team space and senior chief of staff (agent #1413)", () => {
  it("is off until STICKS_HUB_TEAM_SPACE=1", () => {
    expect(hubTeamSpaceOn({})).toBe(false);
    expect(hubTeamSpaceOn({ STICKS_HUB_TEAM_SPACE: "0" })).toBe(false);
    expect(hubTeamSpaceOn({ STICKS_HUB_TEAM_SPACE: "1" })).toBe(true);
  });

  it("makes the hub's own space once, with only the owner in it", async () => {
    const db = fakeDb();
    expect(await hubTeamSpace(db.query as never)).toBeUndefined();
    const a = await ensureHubTeamSpace(db.query as never, "hub-org", "hub/Administrator");
    const b = await ensureHubTeamSpace(db.query as never, "hub-org", "hub/Administrator");
    expect(a).toBe(b);
    expect(db.spaces).toEqual([{ id: a, organizationId: "hub-org", name: HUB_TEAM_SPACE_NAME, isDefault: false }]);
    expect(db.members).toEqual([{ spaceId: a, userId: "hub/Administrator", role: "owner" }]);
    expect(await hubTeamSpace(db.query as never)).toBe(a);
  });

  it("makes the senior chief of staff once, in the hub's space, as a chief who can hire", async () => {
    const db = fakeDb();
    const space = await ensureHubTeamSpace(db.query as never, "hub-org", "hub/Administrator");
    const one = await ensureSeniorChiefOfStaff(db.query as never, space, "hub/Administrator");
    const two = await ensureSeniorChiefOfStaff(db.query as never, space, "hub/Administrator");
    expect(two.id).toBe(one.id);
    const made = db.bots.filter((b) => b.spawnKey === SENIOR_CHIEF_SPAWN_KEY);
    expect(made).toHaveLength(1);
    expect(made[0]?.spaceId).toBe(space);
    expect(made[0]?.name).not.toBe(SENIOR_CHIEF_ROLE);
    expect(made[0]?.description?.startsWith(SENIOR_CHIEF_ROLE)).toBe(true);
    expect(hiringKind({ spawnKey: SENIOR_CHIEF_SPAWN_KEY, description: made[0]?.description ?? "" })).toBe("chief");
  });

  it("keeps out of businesses' records and names neither the engine nor a bot", () => {
    expect(SENIOR_CHIEF_INSTRUCTIONS).toContain("never read a business's own records");
    expect(SENIOR_CHIEF_INSTRUCTIONS).toContain("chief of staff");
    expect(SENIOR_CHIEF_INSTRUCTIONS).toContain("reliability engineer");
    expect(SENIOR_CHIEF_INSTRUCTIONS.toLowerCase()).not.toMatch(/rakazo|rokct/);
    expect(SENIOR_CHIEF_INSTRUCTIONS.replace("never a bot", "")).not.toMatch(/\bbots?\b/i);
  });

  it("knows what the hub is, and that part of its team isn't there yet (Ray 2026-12-28)", () => {
    for (const part of ["It is not the company Sticks Platforms", "ask_chief", "never a customer's", "Until then they don't exist", "hire no stand-ins"]) expect(SENIOR_CHIEF_INSTRUCTIONS).toContain(part);
    expect(RELIABILITY_ENGINEER_INSTRUCTIONS).not.toMatch(/its own Stick/);
    // What stands in for the words of before is exactly what a new one is made with.
    for (const [, now] of SENIOR_CHIEF_WORDS_NOW) expect(SENIOR_CHIEF_INSTRUCTIONS.split(now)).toHaveLength(2);
    for (const [, now] of RELIABILITY_ENGINEER_WORDS_NOW) expect(RELIABILITY_ENGINEER_INSTRUCTIONS.split(now)).toHaveLength(2);
  });

  it("moves the reliability engineer to the hub's space and archives the one left beside the lead", async () => {
    const db = fakeDb();
    db.bots.push({ id: "old-re", spaceId: "biz-space", userId: "hub/Administrator", spawnKey: RELIABILITY_ENGINEER_SPAWN_KEY, archivedAt: null });
    const space = await ensureHubTeamSpace(db.query as never, "hub-org", "hub/Administrator");
    const re = await ensureReliabilityEngineer(db.query as never);
    expect(re?.spaceId).toBe(space);
    expect(re?.id).not.toBe("old-re");
    expect(db.bots.find((b) => b.id === "old-re")?.archivedAt).toBeInstanceOf(Date);
    // Again: the hub's one is found, nothing new is made.
    expect((await ensureReliabilityEngineer(db.query as never))?.id).toBe(re?.id);
    expect(db.bots.filter((b) => b.spawnKey === RELIABILITY_ENGINEER_SPAWN_KEY)).toHaveLength(2);
  });

  it("leaves the reliability engineer beside the lead while the hub has no space of its own", async () => {
    const db = fakeDb();
    const re = await ensureReliabilityEngineer(db.query as never);
    expect(re?.spaceId).toBe("biz-space");
  });

  it("tells only the person in the hub's space which space it is", async () => {
    const db = fakeDb();
    expect(await hubTeamSpaceFor(db.query as never, "tok-owner")).toBeUndefined();
    const space = await ensureHubTeamSpace(db.query as never, "hub-org", "hub/Administrator");
    expect(await hubTeamSpaceFor(db.query as never, "tok-owner")).toBe(space);
    expect(await hubTeamSpaceFor(db.query as never, "tok-biz")).toBeUndefined();
    expect(await hubTeamSpaceFor(db.query as never, "tok-none")).toBeUndefined();
  });
});
