import { describe, expect, it } from "vitest";
import { isSimpleAsk, autoModelChooser, choosePrompt, familyIn, gatewayAsk, parseAutoTiers, workOfRun } from "./model-chooser.js";

const RAW = "acme/acme-lite-1-2, acme/acme-mid-1-2, acme/acme-max-1-2";

/** Work that a person asked for in the chat. */
const chat = (text: () => string) => async (run: { threadId: string }) => ({ key: run.threadId, text: text() });

describe("auto model tiers", () => {
  it("derives version-free family names from the configured models", () => {
    expect(parseAutoTiers(RAW).map((t) => t.family)).toEqual(["lite", "mid", "max"]);
    expect(parseAutoTiers("")).toEqual([]);
    expect(() => parseAutoTiers("no-slash")).toThrow();
  });

  it("finds exactly one family in an answer", () => {
    const tiers = parseAutoTiers(RAW);
    expect(familyIn(tiers, "Mid.")?.id).toBe("acme-mid-1-2");
    expect(familyIn(tiers, "max")?.family).toBe("max");
    expect(familyIn(tiers, "mid or max")).toBeUndefined();
    expect(familyIn(tiers, "medium")).toBeUndefined();
  });

  it("asks with families only, never labels", () => {
    const p = choosePrompt(parseAutoTiers(RAW), "lite", "Draft the tender response");
    expect(p).toContain("lite, mid, max");
    expect(p).toContain("on lite now");
    expect(p).toContain("Draft the tender response");
  });
});

describe("auto model chooser", () => {
  const tiers = parseAutoTiers(RAW);
  const run = { runId: "r1", threadId: "t1", provider: "acme", id: "acme-lite-1-2" };

  it("moves an Auto Stick to the family the cheap model names, once per task", async () => {
    let asked = 0;
    const choose = autoModelChooser({ tiers, work: chat(() => "Write the bid"), ask: async () => (asked++, "max") });
    expect(await choose(run)).toEqual({ provider: "acme", id: "acme-max-1-2" });
    expect(await choose({ ...run, runId: "r2" })).toEqual({ provider: "acme", id: "acme-max-1-2" });
    expect(asked).toBe(1);
  });

  it("asks again for a new task in the same chat", async () => {
    let text = "Write hi";
    let asked = 0;
    const choose = autoModelChooser({ tiers, work: chat(() => text), ask: async () => (asked++, asked === 1 ? "lite" : "mid") });
    expect(await choose(run)).toBeUndefined();
    text = "Plan the whole quarter";
    expect(await choose(run)).toEqual({ provider: "acme", id: "acme-mid-1-2" });
  });

  it("leaves a Stick on a chosen model alone, and stays cheap on any failure", async () => {
    const ask = async () => "max";
    expect(await autoModelChooser({ tiers, work: chat(() => "Write x"), ask })({ ...run, id: "acme-mid-1-2" })).toBeUndefined();
    expect(await autoModelChooser({ tiers, work: chat(() => "Write x"), ask: async () => { throw new Error("down"); } })(run)).toBeUndefined();
    expect(await autoModelChooser({ tiers, work: chat(() => "Write x"), ask: async () => "no idea" })(run)).toBeUndefined();
    expect(await autoModelChooser({ tiers, work: async () => undefined, ask })(run)).toBeUndefined();
  });
});

describe("regular work after a hard question (agent queue item 752)", () => {
  const tiers = parseAutoTiers(RAW);
  const CHEAP = { provider: "acme", id: "acme-lite-1-2" };
  type Run = { trigger: string; routineId: string | null; prompt: string | null; name: string | null };
  const routine = (id: string, name: string, prompt: string): Run => ({ trigger: "routine", routineId: id, name, prompt });
  const user: Run = { trigger: "user", routineId: null, prompt: null, name: null };

  /** One chat of one Stick, wired as in engine.ts; `says` is the family the cheapest model names for a task. */
  function stick(says: (task: string) => string) {
    const runs = new Map<string, Run>();
    const asked: string[] = [];
    const reasons: string[] = [];
    let newest = "";
    const query = async (_sql: string, v: unknown[] = []) => {
      const r = runs.get(v[0] as string);
      return r ? [r] : [];
    };
    const choose = autoModelChooser({
      tiers,
      work: (run) => workOfRun(query, run, async () => newest || undefined),
      ask: async (_tier, prompt) => {
        const task = prompt.split("Task:\n")[1] ?? "";
        asked.push(task);
        return says(task);
      },
      record: (c) => reasons.push(c.reason),
    });
    return {
      asked,
      reasons,
      write: (text: string) => (newest = text),
      run: async (id: string, r: Run) => {
        runs.set(id, r);
        return ((await choose({ runId: id, threadId: "t1", ...CHEAP })) ?? CHEAP).id;
      },
    };
  }

  it("keeps the engine's own routines on the cheapest model, and asks nobody", async () => {
    const s = stick(() => "max");
    s.write("Write the whole tender response, step by step");
    expect(await s.run("r1", user)).toBe("acme-max-1-2");
    for (const [i, name] of ["Morning brief", "Inbox watch", "Waiting on replies", "Weekly review", "Personalise me"].entries())
      expect(await s.run(`w${i}`, routine(`ro${i}`, name, "Write a long report"))).toBe("acme-lite-1-2");
    expect(s.asked).toHaveLength(1);
    expect(s.reasons.slice(1)).toEqual(Array(5).fill("regular work, no chooser call"));
    // and the person's own task goes on where it was
    expect(await s.run("r2", { ...user, trigger: "follow_up" })).toBe("acme-max-1-2");
    expect(s.asked).toHaveLength(1);
  });

  it("chooses for a person's routine from its own prompt, once", async () => {
    const s = stick((task) => (task.includes("tender") ? "max" : "lite"));
    s.write("Write the whole tender response, step by step");
    expect(await s.run("r1", user)).toBe("acme-max-1-2");
    const stock = routine("ro1", "Stock", "Read the stock sheet and draft a list of what is low");
    expect(await s.run("a", stock)).toBe("acme-lite-1-2");
    expect(await s.run("b", stock)).toBe("acme-lite-1-2");
    expect(await s.run("c", routine("ro2", "Tenders", "Compare every new tender with our plan"))).toBe("acme-max-1-2");
    expect(s.asked).toHaveLength(3);
    expect(await s.run("r2", user)).toBe("acme-max-1-2");
    expect(s.asked).toHaveLength(3);
  });

  it("stays on the cheapest when the run cannot be read, or its routine is gone", async () => {
    const broken = autoModelChooser({ tiers, work: (run) => workOfRun(async () => Promise.reject(new Error("db")), run, async () => "Write it"), ask: async () => "max" });
    expect(await broken({ runId: "r", threadId: "t1", ...CHEAP })).toBeUndefined();
    const s = stick(() => "max");
    s.write("Write the whole tender response");
    expect(await s.run("gone", { trigger: "routine", routineId: "ro9", prompt: null, name: null })).toBe("acme-lite-1-2");
  });
});

describe("gateway ask", () => {
  it("sends a tiny request to the provider path and reads the text", async () => {
    const seen: Array<{ url: string; body: { model: string; max_tokens: number } }> = [];
    const fetchFn = (async (url: string, init: { body: string }) => {
      seen.push({ url, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ content: [{ type: "text", text: "mid" }] }), { status: 200 });
    }) as unknown as typeof fetch;
    const ask = gatewayAsk({ baseFor: (p) => `https://gw/${p}`, headersFor: () => ({ "x-api-key": "k" }), fetchFn, answered: () => undefined });
    expect(await ask({ provider: "anthropic", id: "acme-lite-1-2", family: "lite" }, "q")).toBe("mid");
    expect(seen[0]?.url).toBe("https://gw/anthropic/v1/messages");
    expect(seen[0]?.body.max_tokens).toBe(8);
  });
});

describe("simple asks skip the chooser", () => {
  const tiers = parseAutoTiers(RAW);
  const run = { runId: "r1", threadId: "t1", provider: "acme", id: "acme-lite-1-2" };

  it("flags short one-line asks and not hard work", () => {
    expect(isSimpleAsk("Add a note: call Sam")).toBe(true);
    expect(isSimpleAsk("Write the bid")).toBe(false);
    expect(isSimpleAsk("a\nb")).toBe(false);
    expect(isSimpleAsk("x".repeat(121))).toBe(false);
  });

  it("stays on the cheapest without asking", async () => {
    let asked = 0;
    const seen: string[] = [];
    const choose = autoModelChooser({ tiers, work: chat(() => "Add a note: call Sam"), ask: async () => (asked++, "max"), record: (c) => seen.push(c.reason) });
    expect(await choose(run)).toBeUndefined();
    expect(asked).toBe(0);
    expect(seen).toEqual(["simple ask, no chooser call"]);
  });
});
