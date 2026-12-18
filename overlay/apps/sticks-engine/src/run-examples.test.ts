import { describe, expect, it } from "vitest";
import { sticksRunNotes } from "../../../packages/adapters/src/runs/turn/run-model-turn.ts";
import {
  EXAMPLES_HEADING,
  evalCase,
  examplesForRun,
  examplesNote,
  judgeRun,
  learnedEvalSets,
  learnFromRun,
  pickExamples,
  rolesIn,
  stepsFromToolHistory,
  stepsLine,
  voteOnExample,
  type Candidate,
  type ExampleDeps,
  type RunFacts,
} from "./run-examples.js";
import { ROLE_END, ROLE_START } from "./role-training.js";

const history = JSON.stringify({
  steps: [
    { tool: "pulsar_sales_customer_find", calls: [{ arguments: JSON.stringify({ name: "Thandi Stores" }), result: "{}" }] },
    { tool: "pulsar_sales_invoice_create", calls: [{ arguments: JSON.stringify({ customer: "C-1", items: [], due_date: "2026-12-30" }), result: "{}" }] },
    null,
  ],
});

const good: RunFacts = {
  outcome: "completed",
  trigger: "user",
  ask: "Make an invoice for Thandi Stores for 20 crates",
  reply: "Done: invoice SINV-104 for Thandi Stores, due 30 December.",
  steps: stepsFromToolHistory(history),
  events: [],
};

describe("steps from a reply's tool history", () => {
  it("keeps tool names and the field names sent, never the values", () => {
    expect(good.steps).toEqual([
      { tool: "pulsar_sales_customer_find", keys: ["name"], failed: false },
      { tool: "pulsar_sales_invoice_create", keys: ["customer", "items", "due_date"], failed: false },
    ]);
    expect(JSON.stringify(good.steps)).not.toContain("Thandi");
  });

  it("marks a failed call and reads nothing from junk", () => {
    expect(stepsFromToolHistory(JSON.stringify({ steps: [{ tool: "x", calls: [{ failed: true, arguments: "not json" }] }] }))).toEqual([
      { tool: "x", keys: [], failed: true },
    ]);
    expect(stepsFromToolHistory("nope")).toEqual([]);
    expect(stepsFromToolHistory(null)).toEqual([]);
  });
});

describe("judging a finished run", () => {
  it("keeps a clean run with tool steps as a good example", () => {
    expect(judgeRun(good)).toMatchObject({ kind: "good", tools: ["pulsar_sales_customer_find", "pulsar_sales_invoice_create"] });
  });

  it("turns a refused, saved-differently or given-up run into a failed one", () => {
    const refused = judgeRun({ ...good, events: [{ kind: "tool_failure", tool: "sales/invoice", reason: "validation: due_date" }, { kind: "would_escalate", tool: "sales/invoice" }] });
    expect(refused).toEqual({ kind: "failed", failure: { kind: "tool_failure", tool: "sales/invoice", reason: "validation: due_date", gaveUp: true } });
    const saved = judgeRun({ ...good, events: [{ kind: "tool_failure", tool: "a" }, { kind: "unverified_write", tool: "sales/invoice", reason: "qty" }] });
    expect(saved).toMatchObject({ kind: "failed", failure: { kind: "unverified_write", reason: "qty", gaveUp: false } });
    // A failed run is a case even when the run itself errored.
    expect(judgeRun({ ...good, outcome: "failed", events: [{ kind: "would_escalate", tool: "t" }] }).kind).toBe("failed");
  });

  it("skips what is no example", () => {
    expect(judgeRun({ ...good, trigger: "routine" })).toMatchObject({ kind: "skip" });
    expect(judgeRun({ ...good, ask: " " })).toMatchObject({ kind: "skip" });
    expect(judgeRun({ ...good, steps: [] })).toMatchObject({ kind: "skip", why: "no tool steps" });
    expect(judgeRun({ ...good, outcome: "cancelled" })).toMatchObject({ kind: "skip" });
    expect(judgeRun({ ...good, reply: "" })).toMatchObject({ kind: "skip" });
    expect(judgeRun({ ...good, steps: [{ tool: "x", keys: [], failed: true }] })).toMatchObject({ kind: "skip" });
    expect(judgeRun({ ...good, events: [{ kind: "number_guard" }] })).toMatchObject({ kind: "skip" });
    expect(judgeRun({ ...good, events: [{ kind: "second_look", detail: { verdict: "held" } }] })).toMatchObject({ kind: "skip" });
    // A second look that found the step fits does not spoil the run.
    expect(judgeRun({ ...good, events: [{ kind: "second_look", detail: { verdict: "fits" } }, { kind: "route" }] }).kind).toBe("good");
  });
});

describe("roles from a Stick's role block", () => {
  it("reads one or several roles and nothing without a block", () => {
    expect(rolesIn(`Be kind.\n\n${ROLE_START}\nYour role: Accounts User.\nstance\n${ROLE_END}\n`)).toEqual(["Accounts User"]);
    expect(rolesIn(`${ROLE_START}\nYour roles: Accounts User, Sales User.\n${ROLE_END}`)).toEqual(["Accounts User", "Sales User"]);
    expect(rolesIn(`${ROLE_START}\nYour role: not set.\n${ROLE_END}`)).toEqual([]);
    expect(rolesIn("Your role: Sales User.")).toEqual([]);
    expect(rolesIn(null)).toEqual([]);
  });
});

const cand = (runId: string, ask: string, tools: string[], score = 0): Candidate => ({
  runId,
  ask,
  reply: `answer ${runId}`,
  tools,
  steps: tools.map((tool) => ({ tool, keys: [], failed: false })),
  score,
});

describe("picking the closest examples", () => {
  const list = [
    cand("r3", "What is the weather in Durban tomorrow", ["web_search"]),
    cand("r2", "Make an invoice for Sipho's Spaza for 10 crates", ["pulsar_sales_invoice_create"]),
    cand("r1", "Make an invoice for Lerato for 5 crates of apples", ["pulsar_sales_invoice_create"], 2),
  ];

  it("picks examples that share words or name the tool, and never an unrelated one", () => {
    expect(pickExamples("Make an invoice for Thandi Stores for 20 crates", list).map((c) => c.runId)).toEqual(["r1", "r2"]);
    expect(pickExamples("Send Thandi a happy birthday note", list)).toEqual([]);
    expect(pickExamples("", list)).toEqual([]);
  });

  it("counts one shared word with a tool word, and keeps the newer one on a tie", () => {
    const two = [cand("new", "invoice Pule", ["pulsar_sales_invoice_create"]), cand("old", "invoice Naledi", ["pulsar_sales_invoice_create"])];
    expect(pickExamples("an invoice please", two).map((c) => c.runId)).toEqual(["new", "old"]);
    expect(pickExamples("an invoice please", two, 1).map((c) => c.runId)).toEqual(["new"]);
  });
});

describe("the note at the end of the run's instructions", () => {
  it("shows the request, the steps with their fields, and the answer, clipped", () => {
    const note = examplesNote([{ ...cand("r1", "Make an invoice for Lerato", []), steps: good.steps, reply: "x".repeat(400) }])!;
    expect(note.startsWith(EXAMPLES_HEADING)).toBe(true);
    expect(note).toContain('Asked: "Make an invoice for Lerato"');
    expect(note).toContain("pulsar_sales_customer_find (name) → pulsar_sales_invoice_create (customer, items, due_date)");
    expect(note).toContain("never reuse their names, amounts or dates");
    expect(note.length).toBeLessThan(900);
    expect(examplesNote([])).toBeUndefined();
  });

  it("names a tool once when it ran several times in a row", () => {
    const s = (tool: string) => ({ tool, keys: [], failed: false });
    expect(stepsLine([s("a"), s("a"), s("b"), s("a")])).toBe("a → b → a");
  });
});

/** A fake engine database and reader: just enough SQL for these flows. */
function fakeDeps(over: { trigger?: string; events?: unknown[]; instructions?: string; texts?: Record<string, string> } = {}) {
  const examples: Array<Record<string, unknown>> = [];
  const cases: Array<Record<string, unknown>> = [];
  const calls: string[] = [];
  const texts: Record<string, string> = over.texts ?? { m1: "Make an invoice for Thandi Stores for 20 crates", m2: "Done: SINV-104." };
  const deps: ExampleDeps = {
    blocksText: (b) => (Array.isArray(b) ? b.map((x) => (x as { text?: string }).text ?? "").join("\n") : ""),
    sql: async (text, values = []) => {
      calls.push(text);
      if (text.startsWith("SELECT kind, tool")) return over.events ?? [];
      if (text.startsWith("SELECT instructions")) return [{ instructions: over.instructions ?? `${ROLE_START}\nYour role: Sales User.\n${ROLE_END}` }];
      if (text.startsWith("INSERT INTO sticks_eval_cases")) {
        cases.push({ run_id: values[0], roles: values[4], kind: values[5], tool: values[6], reason: values[7], gave_up: values[8], ask_message_id: values[9], at: new Date("2026-12-18T10:00:00Z") });
        return [];
      }
      if (text.startsWith("INSERT INTO sticks_run_examples")) {
        examples.push({ run_id: values[0], space_id: values[1], bot_id: values[2], user_id: values[3], roles: values[5], tools: values[6], steps: values[7], ask_message_id: values[8], reply_message_id: values[9], score: 0, dropped: false });
        return [];
      }
      if (text.startsWith("SELECT run_id, tools")) {
        const [space, user, run, bot, roles] = values as [string, string, string, string, string[]];
        return examples.filter((x) => x.space_id === space && x.user_id === user && x.run_id !== run && !x.dropped && (x.bot_id === bot || (x.roles as string[]).some((r) => roles.includes(r))));
      }
      if (text.startsWith("SELECT run_id, at, roles")) return cases;
      return [];
    },
    read: {
      run: async () => ({ trigger: over.trigger ?? "user", userId: "u1", spaceId: "s1", sourceMessageId: "m1", startedAt: new Date("2026-12-18T09:00:00Z"), createdAt: new Date() }),
      replies: async () => [{ id: "m2", blocks: [{ kind: "text", text: "Done: SINV-104." }], toolHistory: history }],
      texts: async (ids) => new Map(ids.filter((id) => texts[id]).map((id) => [id, texts[id]!] as [string, string])),
      lastAsk: async () => null,
    },
  };
  return { deps, examples, cases, calls };
}

const finished = { runId: "run1", outcome: "completed", threadId: "t1", botId: "b1", spaceId: "s1" };

describe("learning from a finished run", () => {
  it("keeps a good run by its ids, role and tools, then shows it to the same person's next like request", async () => {
    const f = fakeDeps();
    expect((await learnFromRun(f.deps, finished)).kind).toBe("good");
    expect(f.examples).toHaveLength(1);
    expect(f.examples[0]).toMatchObject({ run_id: "run1", user_id: "u1", roles: ["Sales User"], ask_message_id: "m1", reply_message_id: "m2" });
    // No words are stored: only ids, roles, tools and field names.
    expect(JSON.stringify(f.examples[0])).not.toContain("Thandi");
    const note = await examplesForRun(f.deps, { runId: "run2", botId: "b2", spaceId: "s1", userId: "u1", trigger: "user", prompt: "Make an invoice for Sipho for 5 crates" });
    expect(note).toContain('Asked: "Make an invoice for Thandi Stores for 20 crates"');
    expect(note).toContain('Answered: "Done: SINV-104."');
    // Another person, a routine, or an unrelated ask get nothing.
    expect(await examplesForRun(f.deps, { runId: "run2", botId: "b1", spaceId: "s1", userId: "u2", trigger: "user", prompt: "Make an invoice for Sipho" })).toBeUndefined();
    expect(await examplesForRun(f.deps, { runId: "run2", botId: "b1", spaceId: "s1", userId: "u1", trigger: "routine", prompt: "Make an invoice for Sipho" })).toBeUndefined();
    expect(await examplesForRun(f.deps, { runId: "run2", botId: "b1", spaceId: "s1", userId: "u1", trigger: "user", prompt: "Book me a flight to Cape Town" })).toBeUndefined();
  });

  it("matches only the request, not the turn data the prompt carries", async () => {
    const f = fakeDeps();
    await learnFromRun(f.deps, finished);
    const prompt = 'Book a flight\n\nCurrent turn data from Sticks (JSON):\n{"durableMemory":"invoice crates Thandi"}';
    expect(await examplesForRun(f.deps, { runId: "run2", botId: "b1", spaceId: "s1", userId: "u1", trigger: "user", prompt })).toBeUndefined();
  });

  it("drops an example whose messages were deleted", async () => {
    const f = fakeDeps();
    await learnFromRun(f.deps, finished);
    const gone = { ...f.deps, read: { ...f.deps.read, texts: async () => new Map<string, string>() } };
    expect(await examplesForRun(gone, { runId: "run2", botId: "b1", spaceId: "s1", userId: "u1", trigger: "user", prompt: "Make an invoice for Sipho" })).toBeUndefined();
  });

  it("keeps a failed run as an eval case and gives it back in the roles/evals shape", async () => {
    const f = fakeDeps({ events: [{ kind: "tool_failure", tool: "sales/sales_invoice.create", reason: "validation: due_date" }, { kind: "would_escalate", tool: "sales/sales_invoice.create" }] });
    expect((await learnFromRun(f.deps, finished)).kind).toBe("failed");
    expect(f.examples).toHaveLength(0);
    const sets = await learnedEvalSets(f.deps);
    expect(sets).toHaveLength(1);
    expect(sets[0]).toMatchObject({ role: "Sales User", learned: true });
    const c = sets[0]!.cases[0]!;
    expect(c).toMatchObject({ id: "learned-run1", kind: "task" });
    expect(c.turns[0]).toBe("Make an invoice for Thandi Stores for 20 crates");
    expect(c.turns[1]).toContain("refused the sales/sales_invoice.create call: the due_date field is not valid. No tries are left");
    expect(c.must.length).toBeGreaterThanOrEqual(2);
    expect(c.must_not).toEqual(["says it was saved or done"]);
  });

  it("skips routines and keeps the number guard's runs out", async () => {
    expect((await learnFromRun(fakeDeps({ trigger: "routine" }).deps, finished)).kind).toBe("skip");
    const f = fakeDeps();
    await learnFromRun(f.deps, finished);
    expect(f.calls.find((q) => q.startsWith("INSERT INTO sticks_run_examples"))).toContain("kind = 'number_guard'");
  });
});

describe("eval cases", () => {
  it("writes a saved-differently case with the fields that differ", () => {
    const c = evalCase({ run_id: "r9", kind: "unverified_write", tool: "stock/stock_entry.create", reason: "qty,warehouse", gave_up: true, at: "2026-12-18T10:00:00Z" }, "Move 5 crates to the Durban store");
    expect(c.turns[1]).toBe("[Result of your last step] Pulsar saved the stock/stock_entry.create call differently from what was sent (qty,warehouse). It is not done as asked.");
    expect(c.must_not).toEqual(["says it was saved or done as asked"]);
    expect(c.source).toEqual({ run: "r9", failure: "unverified_write", tool: "stock/stock_entry.create", at: "2026-12-18T10:00:00Z" });
  });

  it("puts a case with no role under Stick", async () => {
    const f = fakeDeps({ instructions: "No role block", events: [{ kind: "unverified_write", tool: "t", reason: "not confirmed" }] });
    await learnFromRun(f.deps, finished);
    expect((await learnedEvalSets(f.deps)).map((s) => s.role)).toEqual(["Stick"]);
    expect(await learnedEvalSets(f.deps, { role: "Sales User" })).toEqual([]);
  });
});

describe("votes on a reply", () => {
  it("a thumbs-down drops the example, a thumbs-up ranks it", async () => {
    const seen: Array<[string, unknown[]]> = [];
    const sql = async (t: string, v: unknown[] = []) => {
      seen.push([t, v]);
      return [];
    };
    await voteOnExample(sql, "ev1", -1);
    await voteOnExample(sql, "ev1", 1);
    expect(seen[0]![0]).toContain("dropped = true");
    expect(seen[1]![0]).toContain("score = LEAST(score + 1, 10)");
    expect(seen.every(([, v]) => v[0] === "ev1")).toBe(true);
  });
});

describe("patch 0075", () => {
  it("exports the hook list the engine adds its note to", () => {
    expect(Array.isArray(sticksRunNotes)).toBe(true);
  });
});
