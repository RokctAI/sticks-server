import { describe, expect, it } from "vitest";
import type { AskedRun } from "./asker.js";
import { handedOn } from "./handed-on.js";

/** id, trigger, and the run it came from. */
type Way = Record<string, [trigger: string, from?: string | null, other?: Partial<AskedRun>]>;
const follow = (way: Way, from = "last") =>
  handedOn(
    {
      run: async (id) => (way[id] ? { id, botId: `stick-${id}`, spaceId: "s", userId: "ann", trigger: way[id]![0], sourceMessageId: id, delegatedFromRunId: way[id]![1] ?? null, routineId: null, ...way[id]![2] } : null),
      senderRunOf: async (message) => way[message]![1] ?? undefined,
      startedFrom: async (id) => way[id]![1],
    },
    from,
  ).then(({ steps, told, person }) => ({ steps: steps.map((s) => s.id), told, person }));

describe("where a piece of work came from", () => {
  it("goes back through every Stick to the person's own words", async () => {
    expect(await follow({ last: ["bot_message", "b"], b: ["bot_message", "a"], a: ["user"] })).toEqual({ steps: ["b", "a"], told: true, person: true });
    expect(await follow({ last: ["helper", "a"], a: ["tickets", "b"], b: ["follow_up", null] })).toEqual({ steps: ["a", "b"], told: false, person: true });
  });
  it("knows a ticket of a regular job, and work the engine started, from a person's wish", async () => {
    expect(await follow({ last: ["tickets", "a"], a: ["routine"] })).toEqual({ steps: ["a"], told: false, person: false });
    expect(await follow({ last: ["bot_message", "a"], a: ["follow_up", "nobody-asked"] })).toEqual({ steps: ["a"], told: true, person: false });
  });
  it("ends at another person, another business and a way that can't be followed", async () => {
    const none = { steps: [], told: false, person: false };
    expect(await follow({ last: ["bot_message", "a"], a: ["user", null, { userId: "ben" }] })).toEqual(none);
    expect(await follow({ last: ["bot_message", "a"], a: ["user", null, { spaceId: "t" }] })).toEqual(none);
    expect(await follow({ last: ["bot_message", "gone"] })).toEqual(none);
    expect((await follow({ last: ["bot_message", "last"] })).steps).toHaveLength(12); // a ring ends too
  });
  it("a person's own ask has no way back", async () => {
    expect(await follow({ last: ["user"] })).toEqual({ steps: [], told: false, person: true });
  });
});
