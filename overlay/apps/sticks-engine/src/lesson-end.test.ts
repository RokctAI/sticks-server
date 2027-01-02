import { describe, expect, it } from "vitest";
import { endOldLessons } from "./lesson-host.js";

// Agent queue item 1046. That a lesson really ends, sign-ins and all, is in lesson-chat-db.test.ts, on a real Postgres.
describe("the lessons nobody ended", () => {
  it("one that can't be ended doesn't hold up the others, and stays for the next look", async () => {
    const script = [{ startsAtSeconds: 0, text: "Intro" }];
    let left = ["stuck", "other"];
    const query = async (sql: string, v: unknown[] = []) => {
      if (sql.startsWith("SELECT space_id")) return left.map((id) => ({ space_id: "school", run_id: id, host_space_id: `space-${id}`, started_at: "2026-12-06T08:00:00Z", script }));
      if (sql.startsWith('SELECT id FROM bots') && v[0] === "space-stuck") throw new Error("the database is busy");
      if (sql.startsWith("DELETE FROM sticks_lesson_runs")) left = left.filter((id) => id !== v[1]);
      return [];
    };
    const failed: string[] = [];
    expect(await endOldLessons(query, (run) => failed.push(run.runId), new Date("2026-12-06T13:00:00Z"))).toEqual(["other"]);
    expect(failed).toEqual(["stuck"]);
    expect(left).toEqual(["stuck"]);
  });
});
