import { describe, expect, it } from "vitest";
import { openPulsarSession } from "./pulsar-session.js";
import { createLessonHost, destroyLessonHost, ensureLessonSpace, LESSON_HOST_INSTRUCTIONS, lessonHostSpawnKey, lessonOwnerUserId, lessonStudentUserId, pulsarAccountDisabler, removeLessonSpace } from "./lesson-host.js";

function fakeDb() {
  const bots: Array<{ id: string; spaceId: string; spawnKey: string }> = [];
  const deletes: string[] = [];
  const query = async (sql: string, values: unknown[] = []) => {
    if (sql.startsWith("SELECT id FROM bots")) return bots.filter((b) => b.spaceId === values[0] && b.spawnKey === values[1]).map((b) => ({ id: b.id }));
    if (sql.startsWith("INSERT INTO bots")) bots.push({ id: String(values[0]), spaceId: String(values[1]), spawnKey: String(values[7]) });
    if (sql.includes("to_regclass")) return [{ ok: true }];
    if (sql.startsWith("DELETE FROM bots")) bots.splice(bots.findIndex((b) => b.id === values[0]), 1);
    if (sql.startsWith("DELETE")) deletes.push(sql.split(" ")[2]!);
    return [];
  };
  return { bots, deletes, query };
}

describe("lesson host Stick", () => {
  it("makes one Stick per lesson run, and a new one for a repeat run of the same lesson", async () => {
    const db = fakeDb();
    const a = await createLessonHost(db.query, { spaceId: "s", userId: "u", lessonRunId: "g9-maths-0800", lessonTitle: "Grade 9 Maths" });
    const again = await createLessonHost(db.query, { spaceId: "s", userId: "u", lessonRunId: "g9-maths-0800", lessonTitle: "Grade 9 Maths" });
    const repeat = await createLessonHost(db.query, { spaceId: "s", userId: "u", lessonRunId: "g9-maths-1300", lessonTitle: "Grade 9 Maths" });
    expect(again).toEqual({ id: a.id, created: false });
    expect(repeat.created).toBe(true);
    expect(repeat.id).not.toBe(a.id);
    expect(db.bots.map((b) => b.spawnKey)).toEqual([lessonHostSpawnKey("g9-maths-0800"), lessonHostSpawnKey("g9-maths-1300")]);
  });

  it("destroys the Stick after the run: Pulsar account disabled, engine rows and the Stick deleted", async () => {
    const db = fakeDb();
    const { id } = await createLessonHost(db.query, { spaceId: "s", userId: "u", lessonRunId: "run-1", lessonTitle: "T" });
    const disabled: string[] = [];
    expect(await destroyLessonHost(db.query, async (s) => void disabled.push(s), "s", "run-1")).toBe(true);
    expect(disabled).toEqual([id]);
    expect(db.deletes).toEqual(["sticks_pulsar_tokens", "sticks_keep_going", "sticks_credit_paused", "bots"]);
    expect(db.bots).toHaveLength(0);
    expect(await destroyLessonHost(db.query, async () => {}, "s", "run-1")).toBe(false);
  });

  it("promises a student no help that nobody gives (agent queue item 1045)", () => {
    expect(LESSON_HOST_INSTRUCTIONS).not.toContain("the teacher will follow up");
    expect(LESSON_HOST_INSTRUCTIONS).toContain("an adult they trust right now");
    expect(LESSON_HOST_INSTRUCTIONS).toContain("never say that somebody is coming");
  });

  it("refuses a bad run id", async () => {
    await expect(createLessonHost(fakeDb().query, { spaceId: "s", userId: "u", lessonRunId: "a b", lessonTitle: "T" })).rejects.toThrow();
  });

  it("asks Pulsar to disable the account and treats a missing account as done", async () => {
    const calls: string[] = [];
    const ok = pulsarAccountDisabler(async (url, init) => (calls.push(`${url} ${init.body}`), new Response("{}", { status: 404 })), "https://p", "t");
    await ok("stick-1");
    expect(calls).toEqual(['https://p/api/method/api.sticks.disable_account {"stick_id":"stick-1"}']);
    const bad = pulsarAccountDisabler(async () => new Response("", { status: 500 }), "https://p", "t");
    await expect(bad("x")).rejects.toThrow();
  });

  it("gives each run its own organization owned by a synthetic user, not a real staff member", async () => {
    const calls: Array<{ sql: string; values: unknown[] }> = [];
    const query = async (sql: string, values: unknown[] = []) => void calls.push({ sql, values }) as never;
    const { spaceId, ownerId } = await ensureLessonSpace(query, { lessonRunId: "run-1", lessonTitle: "Quadratics" });
    const org = calls.find((c) => c.sql.startsWith("INSERT INTO organization"))!.values[0];
    expect(ownerId).toBe(lessonOwnerUserId(spaceId));
    const user = calls.find((c) => c.sql.startsWith(`INSERT INTO "user"`))!;
    expect(user.values.slice(0, 3)).toEqual([ownerId, "Lesson host", `${ownerId}@lesson.sticks.invalid`]);
    expect(calls.find((c) => c.sql.startsWith("INSERT INTO member"))!.values.slice(1, 3)).toEqual([org, ownerId]);
    expect(calls.find((c) => c.sql.startsWith("INSERT INTO space_members"))!.values.slice(1, 4)).toEqual([spaceId, org, ownerId]);
    await expect(ensureLessonSpace(query, { lessonRunId: "bad id!", lessonTitle: "T" })).rejects.toThrow("invalid");
  });

  it("a signed-in student sees no real staff email: only the lesson's synthetic owner and students", async () => {
    // A tiny user/member/spaces store: enough for the engine's own org lookup (orgOfSession: the caller's first
    // member row) and upstream's org member list (members of the caller's organization, with name and email).
    const users = new Map<string, { name: string; email: string }>([["teacher", { name: "Ms Dube", email: "dube@school.example" }]]);
    const members: Array<{ org: string; user: string; at: number }> = [{ org: "school", user: "teacher", at: 0 }];
    const spaces: Array<{ id: string; org: string }> = [{ id: "school-space", org: "school" }];
    let tick = 1;
    const query = async (sql: string, values: unknown[] = []) => {
      if (sql.startsWith(`INSERT INTO "user"`) && !users.has(String(values[0]))) users.set(String(values[0]), { name: String(values[1]), email: String(values[2]) });
      if (sql.startsWith("INSERT INTO spaces")) spaces.push({ id: String(values[0]), org: String(values[1]) });
      if (sql.startsWith("INSERT INTO member")) members.push({ org: String(values[1]), user: String(values[2]), at: tick++ });
      if (sql.startsWith(`SELECT "organizationId" FROM spaces`)) return spaces.filter((x) => x.id === values[0]).map((x) => ({ organizationId: x.org }));
      if (sql.startsWith(`DELETE FROM "user"`)) for (const id of [...users.keys()]) if (id.startsWith(String(values[0]).replace("%", ""))) users.delete(id);
      if (sql.startsWith("DELETE FROM organization")) members.splice(0, members.length, ...members.filter((m) => m.org !== values[0]));
      return [];
    };
    const { spaceId: hostSpace } = await ensureLessonSpace(query, { lessonRunId: "run-1", lessonTitle: "T" });
    const lessonOrg = spaces.find((x) => x.id === hostSpace)!.org;
    const student = lessonStudentUserId(hostSpace, "abc123");
    await openPulsarSession(query, { user: "abc123", role: "member", tenant: "abc.usesticks.com", guest: false }, "secret", new Date(), {
      orgId: lessonOrg,
      spaceId: hostSpace,
      userId: student,
    });
    const studentOrgs = members.filter((m) => m.user === student).map((m) => m.org);
    expect(studentOrgs).toEqual([lessonOrg]); // orgOfSession (storage) resolves the lesson's organization
    const visible = members.filter((m) => m.org === lessonOrg).map((m) => users.get(m.user)!);
    expect(visible.map((u) => u.email).every((e) => e.endsWith(".sticks.invalid"))).toBe(true);
    expect(visible.some((u) => u.email.includes("school.example") || u.name === "Ms Dube")).toBe(false);
    await removeLessonSpace(query, hostSpace);
    expect(members.filter((m) => m.org === lessonOrg)).toEqual([]);
    expect([...users.keys()]).toEqual(["teacher"]); // the synthetic owner and the student are gone
  });

  it("removes the run's organization and only that run's student users", async () => {
    const calls: Array<{ sql: string; values: unknown[] }> = [];
    const query = async (sql: string, values: unknown[] = []) => {
      calls.push({ sql, values });
      return sql.startsWith(`SELECT "organizationId"`) ? [{ organizationId: "lesson-org" }] : [];
    };
    await removeLessonSpace(query, "sp1");
    expect(calls.map((c) => c.values)).toEqual([["sp1"], ["lesson-sp1-%"], ["lesson-org"]]);
    expect(calls[2]!.sql).toContain("DELETE FROM organization");
    expect(lessonStudentUserId("sp1", "stu@x")).toBe("lesson-sp1-stu@x");
});
});
