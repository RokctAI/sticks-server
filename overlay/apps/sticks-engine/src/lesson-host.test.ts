import { describe, expect, it } from "vitest";
import { createLessonHost, destroyLessonHost, ensureLessonSpace, lessonHostSpawnKey, lessonStudentUserId, pulsarAccountDisabler, removeLessonSpace } from "./lesson-host.js";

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

  it("gives each run its own space with the school owner in it, and finds it again on a retried start", async () => {
    const calls: Array<{ sql: string; values: unknown[] }> = [];
    let hostSpace: string | undefined;
    const query = async (sql: string, values: unknown[] = []) => {
      calls.push({ sql, values });
      if (sql.startsWith("SELECT s.id FROM spaces")) return hostSpace ? [{ id: hostSpace }] : [];
      if (sql.startsWith("INSERT INTO spaces")) hostSpace = String(values[0]);
      return [];
    };
    const input = { orgId: "org", ownerId: "owner", lessonRunId: "run-1", lessonTitle: "Quadratics" };
    const id = await ensureLessonSpace(query, input);
    expect(await ensureLessonSpace(query, input)).toBe(id);
    const space = calls.find((c) => c.sql.startsWith("INSERT INTO spaces"))!;
    expect(space.values.slice(0, 3)).toEqual([id, "org", "Lesson: Quadratics"]);
    expect(space.sql).toContain("false");
    const member = calls.find((c) => c.sql.startsWith("INSERT INTO space_members"))!;
    expect(member.values.slice(1, 4)).toEqual([id, "org", "owner"]);
    expect(calls.filter((c) => c.sql.startsWith("INSERT INTO spaces"))).toHaveLength(1);
    await expect(ensureLessonSpace(query, { ...input, lessonRunId: "bad id!" })).rejects.toThrow("invalid");
  });

  it("removes the run's space and only that run's student users", async () => {
    const calls: Array<{ sql: string; values: unknown[] }> = [];
    await removeLessonSpace(async (sql, values = []) => void calls.push({ sql, values }) as never, "sp1");
    expect(calls.map((c) => c.values)).toEqual([["lesson-sp1-%"], ["sp1"]]);
    expect(calls[1]!.sql).toContain("DELETE FROM spaces");
    expect(lessonStudentUserId("sp1", "stu@x")).toBe("lesson-sp1-stu@x");
  });
});
