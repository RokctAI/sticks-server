import { describe, expect, it } from "vitest";
import { type AskedRun, type AskerDeps, askerOfRun, pulsarNameFor, sendableName } from "./asker.js";
import { BY_ITSELF } from "./run-from.js";

const ANN = "acme/ann@acme.co";
const BEN = "acme/ben@acme.co";
const run = (id: string, more: Partial<AskedRun> = {}): AskedRun => ({
  id, botId: "sam", spaceId: "acme", userId: ANN, trigger: "user", sourceMessageId: `m-${id}`, delegatedFromRunId: null, routineId: null, ...more,
});
/** Runs by id, the run each waking message was sent from, the people in the space, and which run started a run. */
const deps = (runs: AskedRun[], sent: Record<string, string> = {}, people = 2, started: Record<string, string | null> = {}): AskerDeps => ({
  run: async (id) => runs.find((r) => r.id === id) ?? null,
  senderRunOf: async (message) => sent[message],
  peopleIn: async () => people,
  startedFrom: async (id) => started[id],
});

describe("who asked for a run (agent queue item 393)", () => {
  it("is the person who wrote to the Stick, or whose routine it is", async () => {
    for (const trigger of ["user", "follow_up", "reaction", "call_end", "routine", "messaging"]) {
      expect((await askerOfRun(deps([run("r", { trigger })]), "sam", "r", false))?.userId).toBe(ANN);
    }
    expect((await askerOfRun(deps([run("r", { userId: BEN })]), "sam", "r", false))?.userId).toBe(BEN);
  });

  it("is nobody when someone else wrote in a shared chat app, whatever the run says", async () => {
    expect(await askerOfRun(deps([run("r", { trigger: "messaging" })]), "sam", "r", true)).toBeUndefined();
    expect(await askerOfRun(deps([run("r")]), "sam", "r", true)).toBeUndefined();
  });

  it("is nobody for a run that is not there or is another Stick's", async () => {
    expect(await askerOfRun(deps([]), "sam", "r", false)).toBeUndefined();
    expect(await askerOfRun(deps([run("r", { botId: "lebo" })]), "sam", "r", false)).toBeUndefined();
  });

  it("follows a Stick's message back to the person who asked that Stick", async () => {
    const asked = run("first", { botId: "chief" });
    const between = run("second", { botId: "hr", trigger: "bot_message", sourceMessageId: "to-hr" });
    const last = run("third", { trigger: "bot_message", sourceMessageId: "to-sam" });
    const sent = { "to-hr": "first", "to-sam": "second" };
    expect((await askerOfRun(deps([asked, between, last], sent), "sam", "third", false))?.userId).toBe(ANN);
    // Passed on from a chat app, where anyone may have written: not theirs to use.
    const outside = { ...asked, trigger: "messaging" };
    expect(await askerOfRun(deps([outside, between, last], sent), "sam", "third", false)).toBeUndefined();
  });

  it("is nobody when the Stick that wrote is another space's, another person's, or cannot be found", async () => {
    const woken = run("woken", { trigger: "bot_message", sourceMessageId: "to-sam" });
    const sent = { "to-sam": "from" };
    expect(await askerOfRun(deps([run("from", { spaceId: "globex" }), woken], sent), "sam", "woken", false)).toBeUndefined();
    expect(await askerOfRun(deps([run("from", { userId: BEN }), woken], sent), "sam", "woken", false)).toBeUndefined();
    expect(await askerOfRun(deps([woken], sent), "sam", "woken", false)).toBeUndefined();
    expect(await askerOfRun(deps([woken]), "sam", "woken", false)).toBeUndefined();
  });

  it("ends a loop of Sticks answering each other with nobody", async () => {
    const a = run("a", { trigger: "bot_message", sourceMessageId: "to-a" });
    const b = run("b", { trigger: "bot_message", sourceMessageId: "to-b" });
    expect(await askerOfRun(deps([a, b], { "to-a": "b", "to-b": "a" }), "sam", "a", false)).toBeUndefined();
  });

  it("gives a helper the person of the run it helps", async () => {
    const helper = run("helper", { trigger: "helper", delegatedFromRunId: "r", sourceMessageId: null });
    const result = run("result", { trigger: "helper_result", delegatedFromRunId: "helper", sourceMessageId: null });
    expect((await askerOfRun(deps([run("r"), helper, result]), "sam", "result", false))?.userId).toBe(ANN);
  });

  it("names the routine the work started from, also for a Stick or a helper it was passed to", async () => {
    const daily = run("r", { trigger: "routine", routineId: "daily" });
    const helper = run("helper", { trigger: "helper", delegatedFromRunId: "r", sourceMessageId: null });
    const passed = run("passed", { botId: "lebo", trigger: "bot_message", sourceMessageId: "to-lebo" });
    const all = deps([daily, helper, passed], { "to-lebo": "r" });
    for (const [stick, id] of [["sam", "r"], ["sam", "helper"], ["lebo", "passed"]] as const) {
      expect(await askerOfRun(all, stick, id, false)).toEqual({ userId: ANN, routineId: "daily" });
    }
    expect(await askerOfRun(deps([run("u")]), "sam", "u", false)).toEqual({ userId: ANN });
  });

  it("takes a ticket for its person's only when they are alone in the space", async () => {
    const ticket = run("t", { trigger: "tickets", sourceMessageId: null });
    expect((await askerOfRun(deps([ticket], {}, 1, { t: null }), "sam", "t", false))?.userId).toBe(ANN);
    expect(await askerOfRun(deps([ticket], {}, 2, { t: null }), "sam", "t", false)).toBeUndefined();
    // Nobody kept who wrote it.
    expect(await askerOfRun(deps([ticket], {}, 1), "sam", "t", false)).toBeUndefined();
  });

  it("follows a ticket a Stick wrote back to who asked that Stick, or to the routine it wrote it in (item 862)", async () => {
    const ticket = run("t", { trigger: "tickets", sourceMessageId: null });
    const written = (writer: AskedRun, people = 1) => askerOfRun(deps([ticket, writer], {}, people, { t: "w" }), "sam", "t", false);
    expect(await written(run("w", { botId: "chief" }))).toEqual({ userId: ANN });
    expect(await written(run("w", { botId: "chief", trigger: "routine", routineId: "brief" }))).toEqual({ userId: ANN, routineId: "brief" });
    for (const other of [{ userId: BEN }, { spaceId: "globex" }, { trigger: "messaging" }]) expect(await written(run("w", { botId: "chief", ...other }))).toBeUndefined();
    expect(await written(run("w", { botId: "chief" }), 2)).toBeUndefined();
    expect(await askerOfRun(deps([ticket], {}, 1, { t: "gone" }), "sam", "t", false)).toBeUndefined();
  });

  it("a run pushed on by the engine is for whoever the run before it was for (item 862)", async () => {
    const pushed = run("p", { trigger: "follow_up", sourceMessageId: null });
    const after = (before: AskedRun) => askerOfRun(deps([pushed, before], {}, 1, { p: "b" }), "sam", "p", false);
    expect(await after(run("b"))).toEqual({ userId: ANN });
    expect(await after(run("b", { trigger: "messaging" }))).toEqual({ userId: ANN });
    expect(await after(run("b", { trigger: "routine", routineId: "brief" }))).toEqual({ userId: ANN, routineId: "brief" });
    expect(await askerOfRun(deps([pushed], {}, 1, { p: "gone" }), "sam", "p", false)).toBeUndefined();
  });
});

describe("a run the engine starts by itself (agent queue item 1154)", () => {
  it("is nobody's ask, nor is a helper of it, a Stick it writes to, a ticket it writes or a push after it", async () => {
    const board = run("board", { trigger: "follow_up", sourceMessageId: null });
    const helper = run("helper", { trigger: "helper", delegatedFromRunId: "board", sourceMessageId: null });
    const told = run("told", { botId: "lebo", trigger: "bot_message", sourceMessageId: "to-lebo" });
    const ticket = run("ticket", { trigger: "tickets", sourceMessageId: null });
    const pushed = run("pushed", { trigger: "follow_up", sourceMessageId: null });
    const all = deps([board, helper, told, ticket, pushed], { "to-lebo": "board" }, 1, { board: BY_ITSELF, ticket: "board", pushed: BY_ITSELF });
    for (const [stick, id] of [["sam", "board"], ["sam", "helper"], ["lebo", "told"], ["sam", "ticket"], ["sam", "pushed"]] as const) {
      expect(await askerOfRun(all, stick, id, false), id).toEqual({ userId: ANN, unasked: true });
    }
  });
});

describe("the name Pulsar is sent", () => {
  it("is never cut short or changed", () => {
    expect(sendableName("Ann.Smith@acme.co")).toBe("Ann.Smith@acme.co");
    expect(sendableName("Administrator")).toBe("Administrator");
    expect(sendableName("a".repeat(140))).toHaveLength(140);
    for (const bad of ["a".repeat(141), "", null, undefined, " ann", "ann\nbob", "zoë"]) expect(sendableName(bad)).toBeUndefined();
  });

  it("is nobody when the engine finds no such person in the Stick's business", async () => {
    expect(await pulsarNameFor(async () => [], "sam", ANN)).toBeUndefined();
    expect(await pulsarNameFor(async (sql) => (sql.includes("AS name") ? [{ name: null }] : []), "sam", "onboarding-1")).toBeUndefined();
  });
});
