import { describe, expect, it } from "vitest";
import { KeepGoingStore } from "./keep-going.js";
import { blocksText, keepGoingAfterRun, queueFollowUpDurable, type FollowUpDeps, type KeepGoingDeps, type SnapshotReader } from "./keep-going-wiring.js";

const E = { runId: "r1", outcome: "completed", spaceId: "s1", threadId: "t1", botId: "b1" };
const NOW = new Date("2026-11-23T08:00:00Z");
const SETTINGS = { enabled: true, maxNoProgress: 3, maxPerDay: 20, gapSeconds: 60 };

function db(goal?: { goal: string; done: boolean }) {
  const kg = new Map<string, unknown>();
  return async (sql: string, p: unknown[] = []): Promise<unknown[]> => {
    if (sql.includes("FROM sticks_goals")) return goal ? [{ goal: goal.goal, done_at: goal.done ? NOW : null, done_note: null }] : [];
    if (sql.includes("FROM sticks_keep_going")) return kg.has(p[0] as string) ? [kg.get(p[0] as string)] : [];
    if (sql.startsWith("INSERT INTO sticks_keep_going")) kg.set(p[0] as string, { enabled: true, state: JSON.parse(p[1] as string) });
    return [];
  };
}

function reader(over: Partial<SnapshotReader> = {}): SnapshotReader {
  return {
    run: async () => ({ status: "completed", completedAt: new Date(NOW.getTime() - 120_000), userId: "u1" }),
    lastMessage: async () => ({ role: "bot", blocks: [{ kind: "text", text: "Done the first part." }], createdAt: new Date(NOW.getTime() - 120_000) }),
    tickets: async () => [],
    scratchpad: async () => [],
    helperChat: async () => false,
    ...over,
  };
}

function deps(query: ReturnType<typeof db>, read: SnapshotReader, onDuty = true, spent = 0, helperAtWork = { v: false }) {
  const queued: Array<{ prompt: string; delay: number }> = [];
  const asked: Array<{ user: string; spent: number; title: string; rounds?: number }> = [];
  const held: string[] = [];
  const d: KeepGoingDeps = {
    store: new KeepGoingStore(query),
    helper: { atWork: async () => helperAtWork.v, hold: async (e) => void held.push(e.runId), release: async () => void held.splice(0) },
    query,
    read,
    settings: () => SETTINGS,
    onDuty: async () => onDuty,
    standing: async () => ({ today: "2026-11-23", since: new Date("2026-11-22T22:00:00Z"), spent }),
    atDayLimit: async (_e, user, s, title, rounds) => void asked.push({ user, spent: s.spent, title, ...(rounds === undefined ? {} : { rounds }) }),
    queueFollowUp: async (_e, _u, prompt, delay) => void queued.push({ prompt, delay }),
    now: () => NOW,
  };
  return { d, queued, asked, held };
}

describe("keep-going after a run (wired through the run-finished hook)", () => {
  it("an unfinished goal keeps the Stick going: one follow-up queued, mentioning the goal", async () => {
    const { d, queued } = deps(db({ goal: "invoice every open job", done: false }), reader());
    expect(await keepGoingAfterRun(d, E)).toBe("continue");
    expect(queued).toHaveLength(1);
    expect(queued[0]!.prompt).toContain("invoice every open job");
    expect(queued[0]!.delay).toBe(60);
  });
  it("a finished goal and no open work: complete, nothing queued", async () => {
    const { d, queued } = deps(db({ goal: "x", done: true }), reader());
    expect(await keepGoingAfterRun(d, E)).toBe("complete");
    expect(queued).toHaveLength(0);
  });
  it("open tickets keep it going; a question to the owner stops it", async () => {
    const tickets = async () => [{ id: "k1", title: "Send quote", status: "todo" }];
    expect(await keepGoingAfterRun(deps(db(), reader({ tickets })).d, E)).toBe("continue");
    const asks = reader({ tickets, lastMessage: async () => ({ role: "bot", blocks: [{ kind: "text", text: "Should I send it now?" }], createdAt: NOW }) });
    expect(await keepGoingAfterRun(deps(db(), asks).d, E)).toBe("blocked");
  });
  it("past the day limit it is not pushed on, and its owner is asked, once there is work left (queue item 754)", async () => {
    const tickets = async () => [{ id: "k1", title: "Send quote", status: "todo" }];
    const over = deps(db(), reader({ tickets }), true, 5.1);
    expect(await keepGoingAfterRun(over.d, E)).toBe("day limit");
    expect(over.queued).toHaveLength(0);
    expect(over.asked).toEqual([{ user: "u1", spent: 5.1, title: "Send quote" }]);
    const under = deps(db(), reader({ tickets }), true, 4.9);
    expect(await keepGoingAfterRun(under.d, E)).toBe("continue");
    expect(under.asked).toHaveLength(0);
    const nothingLeft = deps(db(), reader(), true, 50);
    expect(await keepGoingAfterRun(nothingLeft.d, E)).toBe("complete");
    expect(nothingLeft.asked).toHaveLength(0);
  });
  it("after 20 pushes in a day its owner is asked too, once there is work left (queue item 793)", async () => {
    // Its work moves on each time, so that the stop after three tries without progress is not what is looked at.
    let n = 0;
    const read = reader({ tickets: async () => [{ id: `k${n}`, title: "Send quote", status: "todo" }] });
    const { d, queued, asked } = deps(db(), read, true, 0.4);
    const go = () => keepGoingAfterRun({ ...d, now: () => new Date(NOW.getTime() + ++n * 120_000) }, E);
    for (let i = 0; i < 20; i++) expect(await go()).toBe("continue");
    expect(asked).toHaveLength(0);
    expect(await go()).toBe("round limit");
    expect(queued).toHaveLength(20);
    expect(asked).toEqual([{ user: "u1", spent: 0.4, title: "Send quote", rounds: 20 }]);
  });
  it("a run in a helper's own chat never pushes the Stick on, nor asks its owner (queue item 794)", async () => {
    const tickets = async () => [{ id: "k1", title: "Send quote", status: "todo" }];
    const helper = deps(db(), reader({ tickets, helperChat: async (id) => id === "helper-chat" }), true, 50);
    expect(await keepGoingAfterRun(helper.d, { ...E, threadId: "helper-chat" })).toBe("helper");
    expect(helper.queued).toHaveLength(0);
    expect(helper.asked).toHaveLength(0);
    // Nor is it told to ask for overtime there, where nobody would read it.
    const late = deps(db(), reader({ tickets, helperChat: async () => true }), false);
    late.d.overtime = async () => ({ choice: "ask", limit: 120 });
    expect(await keepGoingAfterRun(late.d, E)).toBe("helper");
    expect(late.queued).toHaveLength(0);
  });
  it("off duty or outside hours: not pushed on", async () => {
    const { d, queued } = deps(db({ goal: "x", done: false }), reader(), false);
    expect(await keepGoingAfterRun(d, E)).toBe("resting");
    expect(queued).toHaveLength(0);
  });
  it("outside hours with overtime: work goes on, or the Stick is told once to ask whether to keep going", async () => {
    const working = deps(db({ goal: "x", done: false }), reader(), false);
    working.d.overtime = async () => ({ choice: "work", limit: 120 });
    expect(await keepGoingAfterRun(working.d, E)).toBe("overtime: continue");
    expect(working.queued).toHaveLength(1);
    const asking = deps(db({ goal: "x", done: false }), reader(), false);
    asking.d.overtime = async () => ({ choice: "ask", limit: 120 });
    expect(await keepGoingAfterRun(asking.d, E)).toBe("overtime ask");
    expect(asking.queued[0]!.prompt).toContain("overtime limit (2 hours");
    const resting = deps(db({ goal: "x", done: false }), reader(), false);
    resting.d.overtime = async () => ({ choice: "rest", limit: 120 });
    expect(await keepGoingAfterRun(resting.d, E)).toBe("resting");
    expect(resting.queued).toHaveLength(0);
  });
  it("while a helper of the chat is at work nothing is pushed or asked, on duty or not; after it all goes on as before (queue item 809)", async () => {
    const tickets = async () => [{ id: "k1", title: "Send quote", status: "todo" }];
    for (const onDuty of [true, false]) {
      const helper = { v: true };
      const s = deps(db(), reader({ tickets }), onDuty, 50, helper);
      expect(await keepGoingAfterRun(s.d, E)).toBe("helper at work");
      expect(s.held).toEqual(["r1"]);
      expect([s.queued, s.asked]).toEqual([[], []]);
      helper.v = false;
      expect(await keepGoingAfterRun(s.d, E)).toBe(onDuty ? "day limit" : "resting");
      expect(s.held).toEqual([]);
    }
    const free = deps(db(), reader({ tickets }));
    expect(await keepGoingAfterRun(free.d, E)).toBe("continue");
  });
  it("only completed runs count", async () => {
    expect(await keepGoingAfterRun(deps(db({ goal: "x", done: false }), reader()).d, { ...E, outcome: "failed" })).toBe("not completed");
  });
  it("reads only text blocks", () => {
    expect(blocksText([{ kind: "text", text: "a" }, { kind: "image" }, { kind: "text", text: "b" }])).toBe("a\nb");
  });
});

describe("follow-ups survive a sleep or move, and nothing starts during a drain", () => {
  function fu(draining: { v: boolean }) {
    const runs: Array<{ id: string; wakeAt: Date }> = [];
    const enqueued: string[] = [];
    const timers: Array<() => void> = [];
    const d: FollowUpDeps = {
      createQueuedRun: async (_e, _u, _p, wakeAt) => {
        runs.push({ id: `run${runs.length + 1}`, wakeAt });
        return `run${runs.length}`;
      },
      enqueue: async (id) => void enqueued.push(id),
      draining: () => draining.v,
      schedule: (fn) => void timers.push(fn),
      now: () => NOW,
    };
    return { d, runs, enqueued, timers };
  }
  it("writes a queued run waking at the end of the gap at once (idle reports it as next_wake_at), then starts it", async () => {
    const f = fu({ v: false });
    expect(await queueFollowUpDurable(f.d, E, "u1", "go on", 60)).toBe("run1");
    expect(f.runs[0]!.wakeAt.toISOString()).toBe("2026-11-23T08:01:00.000Z");
    f.timers[0]!();
    expect(f.enqueued).toEqual(["run1"]);
  });
  it("while draining nothing is written", async () => {
    const f = fu({ v: true });
    expect(await queueFollowUpDurable(f.d, E, "u1", "go on", 60)).toBeUndefined();
    expect(f.runs).toHaveLength(0);
  });
  it("a drain that starts in the gap leaves the run queued (not started) for the docker that comes back", async () => {
    const draining = { v: false };
    const f = fu(draining);
    await queueFollowUpDurable(f.d, E, "u1", "go on", 60);
    draining.v = true;
    f.timers[0]!();
    expect(f.enqueued).toHaveLength(0);
    expect(f.runs).toHaveLength(1);
  });
  it("keep-going decides nothing while draining", async () => {
    const { d, queued } = deps(db({ goal: "x", done: false }), reader());
    expect(await keepGoingAfterRun({ ...d, draining: () => true }, E)).toBe("moving");
    expect(queued).toHaveLength(0);
  });
  it("a drain of another tenant does not stop this one; a drain of this tenant does", async () => {
    const f = fu({ v: false });
    f.d.draining = (e) => e.spaceId === "s-other";
    expect(await queueFollowUpDurable(f.d, E, "u1", "go on", 60)).toBe("run1");
    expect(await queueFollowUpDurable(f.d, { ...E, spaceId: "s-other" }, "u1", "go on", 60)).toBeUndefined();
  });
});
