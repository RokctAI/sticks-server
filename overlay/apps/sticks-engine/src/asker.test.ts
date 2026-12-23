import { describe, expect, it } from "vitest";
import { type AskedRun, type AskerDeps, askerOfRun, pulsarNameFor, sendableName } from "./asker.js";

const ANN = "acme/ann@acme.co";
const BEN = "acme/ben@acme.co";
const run = (id: string, more: Partial<AskedRun> = {}): AskedRun => ({
  id, botId: "sam", spaceId: "acme", userId: ANN, trigger: "user", sourceMessageId: `m-${id}`, delegatedFromRunId: null, routineId: null, ...more,
});
/** Runs by id, the run each waking message was sent from, and the people in the space. */
const deps = (runs: AskedRun[], sent: Record<string, string> = {}, people = 2): AskerDeps => ({
  run: async (id) => runs.find((r) => r.id === id) ?? null,
  senderRunOf: async (message) => sent[message],
  peopleIn: async () => people,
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
    expect((await askerOfRun(deps([ticket], {}, 1), "sam", "t", false))?.userId).toBe(ANN);
    expect(await askerOfRun(deps([ticket], {}, 2), "sam", "t", false)).toBeUndefined();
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
