import { describe, expect, it } from "vitest";
import { BUSY_SINCE_MS, BUSY_STALE_MS, OFTEN_MS, SKIPS_KEEP_DAYS, WORKING_STATUSES, busyGate, busyRun, comesOften, recordSkip, type BusySkip } from "./routine-busy-skip.js";

type Run = { id: string; botId: string; status: string; trigger: string; createdAt: Date; updatedAt: Date; wakeAt: Date | null };
type Routine = { id: string; watch: string | null; lastRunAt: Date | null };

const due = new Date("2026-12-19T09:00:00Z");
const now = new Date("2026-12-19T09:00:05Z");
const min = 60_000;
const ago = (ms: number) => new Date(due.getTime() - ms);
const routine = { id: "r1", botId: "b1", spaceId: "s1" };

/** A SQL stand-in that answers the two queries the way Postgres would, from a list of runs and routines. */
function fakeDb(runs: Run[], routines: Routine[], fail = false) {
  const query = async (text: string, values: unknown[] = []) => {
    if (fail) throw new Error("database down");
    if (text.includes("FROM routines")) {
      const r = routines.find((x) => x.id === values[0]);
      return r ? [{ watch: r.watch !== null, lastRunAt: r.lastRunAt }] : [];
    }
    if (text.includes("FROM runs")) {
      const [botId, createdBy, updatedSince, at] = values as [string, Date, Date, Date];
      expect(text).toContain(`status IN ('queued', 'leased', 'running')`);
      return runs
        .filter((r) => r.botId === botId && WORKING_STATUSES.includes(r.status) && r.createdAt <= createdBy && r.updatedAt >= updatedSince)
        .filter((r) => r.wakeAt === null || r.wakeAt <= at)
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
        .slice(0, 1)
        .map(({ id, trigger, createdAt }) => ({ id, trigger, createdAt }));
    }
    throw new Error(`unexpected query: ${text}`);
  };
  return query;
}

const run = (over: Partial<Run> = {}): Run => ({
  id: "run1",
  botId: "b1",
  status: "running",
  trigger: "chat",
  createdAt: ago(40 * min),
  updatedAt: now,
  wakeAt: null,
  ...over,
});
const hourly: Routine = { id: "r1", watch: null, lastRunAt: ago(60 * min) };

async function gate(runs: Run[], routines: Routine[], fail = false) {
  const logs: BusySkip[] = [];
  const allowed = await busyGate(fakeDb(runs, routines, fail), (s) => logs.push(s), () => now)(routine, due);
  return { allowed, logs };
}

describe("skip a routine tick while its Stick is busy (queue item 87)", () => {
  it("skips an hourly routine's tick while the Stick is still in a long run, and logs it", async () => {
    const { allowed, logs } = await gate([run()], [hourly]);
    expect(allowed).toBe(false);
    expect(logs).toEqual([{ routine: "r1", stick: "b1", due: due.toISOString(), busy_run: "run1", busy_trigger: "chat" }]);
  });

  it("skips while earlier routine runs are still queued behind the work", async () => {
    const { allowed } = await gate([run({ status: "queued", trigger: "routine", id: "q1" })], [hourly]);
    expect(allowed).toBe(false);
  });

  it("skips a change watch's tick while the Stick is busy, however long ago it last ran", async () => {
    const { allowed } = await gate([run({ status: "leased" })], [{ id: "r1", watch: "{}", lastRunAt: null }]);
    expect(allowed).toBe(false);
  });

  it("runs as before when the Stick is free", async () => {
    expect((await gate([], [hourly])).allowed).toBe(true);
    expect((await gate([run({ status: "completed" }), run({ status: "failed" })], [hourly])).allowed).toBe(true);
  });

  it("is not held back by another Stick's run", async () => {
    expect((await gate([run({ botId: "b2" })], [hourly])).allowed).toBe(true);
  });

  it("is not held back by a question waiting on a person", async () => {
    expect((await gate([run({ status: "waiting_input" }), run({ status: "waiting_takeover" })], [hourly])).allowed).toBe(true);
  });

  it("is not held back by a run that started together with the tick (two routines due at 09:00)", async () => {
    expect((await gate([run({ createdAt: ago(BUSY_SINCE_MS - 1000) })], [hourly])).allowed).toBe(true);
    expect((await gate([run({ createdAt: ago(BUSY_SINCE_MS) })], [hourly])).allowed).toBe(false);
  });

  it("is not held back by a dead run that stopped moving, or by one waiting for a later retry", async () => {
    const stale = new Date(now.getTime() - BUSY_STALE_MS - 1000);
    expect((await gate([run({ updatedAt: stale })], [hourly])).allowed).toBe(true);
    expect((await gate([run({ status: "queued", wakeAt: new Date(now.getTime() + 5 * min) })], [hourly])).allowed).toBe(true);
  });

  it("lets a daily routine wait for the Stick as before, so a Morning brief is never lost", async () => {
    const daily: Routine = { id: "r1", watch: null, lastRunAt: ago(24 * 60 * min) };
    expect((await gate([run()], [daily])).allowed).toBe(true);
    const neverRan: Routine = { id: "r1", watch: null, lastRunAt: null };
    expect((await gate([run()], [neverRan])).allowed).toBe(true);
  });

  it("never stops a routine when the check itself fails", async () => {
    expect((await gate([run()], [hourly], true)).allowed).toBe(true);
    expect((await gate([run()], [])).allowed).toBe(true);
  });

  it("counts a routine as coming often only under 6 hours since its last run", () => {
    expect(comesOften({ watch: false, lastRunAt: ago(OFTEN_MS - 1) }, due)).toBe(true);
    expect(comesOften({ watch: false, lastRunAt: ago(OFTEN_MS) }, due)).toBe(false);
    expect(comesOften({ watch: false, lastRunAt: ago(OFTEN_MS - 1).toISOString() }, due)).toBe(true);
    expect(comesOften(undefined, due)).toBe(false);
  });

  it("asks for the oldest busy run of that Stick", async () => {
    const found = await busyRun(fakeDb([run({ id: "late", createdAt: ago(5 * min) }), run({ id: "early" })], []), "b1", due, now);
    expect(found?.id).toBe("early");
  });

  it("still skips the tick when counting the skip fails (queue item 101)", async () => {
    const allowed = await busyGate(fakeDb([run()], [hourly]), async () => {
      throw new Error("count failed");
    }, () => now)(routine, due);
    expect(allowed).toBe(false);
  });
});

describe("count each skipped tick per day, Stick and routine (queue item 101)", () => {
  it("adds one to the routine's row for the UTC day the tick was due, and drops counts past the keep days", async () => {
    const calls: Array<{ text: string; values: unknown[] }> = [];
    const query = async (text: string, values: unknown[] = []) => {
      calls.push({ text, values });
      return [];
    };
    await recordSkip(query, { routine: "r1", stick: "b1", due: "2026-12-19T23:30:00.000Z", busy_run: "run1", busy_trigger: "chat" });
    expect(calls).toHaveLength(2);
    expect(calls[0]!.text).toContain("INSERT INTO sticks_routine_skips");
    expect(calls[0]!.text).toContain("ON CONFLICT (day, stick, routine) DO UPDATE SET skips = sticks_routine_skips.skips + 1");
    expect(calls[0]!.values).toEqual(["2026-12-19", "b1", "r1", new Date("2026-12-19T23:30:00.000Z")]);
    expect(calls[1]!.text).toContain("DELETE FROM sticks_routine_skips WHERE day <");
    expect(calls[1]!.values).toEqual([new Date(Date.parse("2026-12-19T23:30:00.000Z") - SKIPS_KEEP_DAYS * 86_400_000).toISOString().slice(0, 10)]);
  });
});
