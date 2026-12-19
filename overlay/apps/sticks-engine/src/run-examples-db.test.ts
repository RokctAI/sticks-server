import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sessionCookieHeader } from "../../../packages/testkit/src/index.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { asSystem, runAsSystem } from "../../../packages/db/src/database/row-security.ts";
import { createThreadMessage, type PrismaClient } from "../../../packages/db/src/index.ts";
import { type EngineHandles, startEngine } from "./engine.js";
import { recordHarnessEvent } from "./harness.js";
import { blocksText } from "./keep-going-wiring.js";
import { ROLE_END, ROLE_START } from "./role-training.js";
import {
  dropExample,
  EXAMPLES_HEADING,
  examplesForRun,
  learnedEvalSets,
  learnFromRun,
  MAX_EXAMPLES_PER_PERSON,
  prismaExampleReader,
  voteOnExample,
  type ExampleDeps,
} from "./run-examples.js";

// Queue item 58, the part run-examples.test.ts could not check: learn-from-runs records saved to and read back from a
// real Postgres, on the engine's own tables, login and Prisma reader (message text decrypted). Each run here is a real
// run row with real messages, written the way upstream writes them; only the model is left out.
const ORIGIN = "http://127.0.0.1:5173";
// A fixture, not a credential. Kept apart from the header prefix so the header is built, not written out.
const ENGINE_SECRET = "engine-secret-for-tests-" + "0058";

type Seeded = { runId: string; askId: string; replyId: string };

describe("learn from runs on a real database (queue item 58)", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  let deps: ExampleDeps;
  let userId = "";
  let spaceId = "";
  let botId = "";
  let threadId = "";
  let cookie = "";

  const rpc = async <T>(procedure: string, json: unknown): Promise<T> => {
    const res = await handles.app.request(`/rpc/${procedure}`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie, origin: ORIGIN },
      body: JSON.stringify({ json }),
    });
    const parsed = (await res.json()) as { json?: T; error?: { message?: string } };
    if (res.status >= 400 || parsed.error) throw new Error(`${procedure} ${res.status}: ${parsed.error?.message ?? ""}`);
    return parsed.json as T;
  };

  /** A Stick with a role block in its instructions, and its chat. */
  const newStick = async (name: string, role: string) => {
    const bot = await rpc<{ id: string }>("bots/create", { name, title: name, description: "", instructions: "" });
    await handles.sql(`UPDATE bots SET instructions = $2 WHERE id = $1`, [bot.id, `Be kind.\n\n${ROLE_START}\nYour role: ${role}.\n${ROLE_END}\n`]);
    const thread = await prisma.thread.findFirstOrThrow({ where: { botId: bot.id }, orderBy: { createdAt: "asc" } });
    return { botId: bot.id, threadId: thread.id };
  };

  /**
   * One person's request and the Stick's reply, as a run writes them: the run is running while it writes, then
   * finishes. Tool steps go in the reply's tool history (encrypted, like upstream's), never in its blocks.
   */
  const seedRun = async (o: {
    ask: string;
    reply: string;
    steps?: Array<{ tool: string; args: Record<string, unknown>; failed?: boolean }>;
    status?: "completed" | "failed";
    source?: boolean;
    stick?: { botId: string; threadId: string };
  }): Promise<Seeded> => {
    const stick = o.stick ?? { botId, threadId };
    const ask = await createThreadMessage(prisma, { threadId: stick.threadId, role: "user", blocks: [{ kind: "text", text: o.ask }], authorUserId: userId });
    const task = await prisma.task.create({ data: { spaceId, userId, botId: stick.botId, threadId: stick.threadId, prompt: o.ask, status: "running" } });
    const run = await prisma.run.create({
      data: {
        spaceId,
        userId,
        botId: stick.botId,
        threadId: stick.threadId,
        taskId: task.id,
        status: "running",
        trigger: "user",
        // Started after the request was written, as a real run is: harness events count from here.
        startedAt: new Date(),
        ...(o.source === false ? {} : { sourceMessageId: ask.id }),
      },
    });
    const steps = (o.steps ?? []).map((s) => ({
      tool: s.tool,
      calls: [{ arguments: JSON.stringify(s.args), result: "{}", ...(s.failed ? { failed: true as const } : {}) }],
    }));
    const reply = await createThreadMessage(prisma, {
      threadId: stick.threadId,
      role: "bot",
      botId: stick.botId,
      runId: run.id,
      blocks: [{ kind: "text", text: o.reply }],
      ...(steps.length ? { toolHistory: { steps } } : {}),
    });
    const status = o.status ?? "completed";
    await prisma.run.update({ where: { id: run.id }, data: { status, completedAt: new Date() } });
    await prisma.task.update({ where: { id: task.id }, data: { status } });
    return { runId: run.id, askId: ask.id, replyId: reply.id };
  };

  const finished = (s: Seeded, outcome = "completed", stick = { botId, threadId }) =>
    learnFromRun(deps, { runId: s.runId, outcome, threadId: stick.threadId, botId: stick.botId, spaceId });

  const exampleRow = async (runId: string) =>
    ((await handles.sql(`SELECT * FROM sticks_run_examples WHERE run_id = $1`, [runId])) as Array<Record<string, unknown>>)[0];

  const nextRun = (prompt: string, over: Partial<{ userId: string; spaceId: string; botId: string; runId: string }> = {}) =>
    examplesForRun(deps, { runId: over.runId ?? "run-not-yet-written", botId: over.botId ?? botId, spaceId: over.spaceId ?? spaceId, userId: over.userId ?? userId, trigger: "user", prompt });

  const invoiceSteps = [
    { tool: "pulsar_sales_customer_find", args: { name: "Thandi Stores" } },
    { tool: "pulsar_sales_invoice_create", args: { customer: "C-1", items: [{ item: "crate", qty: 20 }], due_date: "2026-12-30" } },
  ];

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-examples-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-examples-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString() },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN },
    });
    prisma = asSystem(handles.prisma);
    // The same deps the engine builds (engine.ts): its owner SQL and the Prisma reader that decrypts message text.
    deps = { sql: handles.sql, blocksText, read: prismaExampleReader(handles.prisma, blocksText, (fn) => runAsSystem("run examples test", fn)) };

    const signup = await handles.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ email: `examples-${Date.now()}@sticks.test`, password: "test-password-123", name: "Examples tester" }),
    });
    expect(signup.status).toBeLessThan(400);
    cookie = sessionCookieHeader(signup);
    const stick = await newStick("Sales", "Sales User");
    [botId, threadId] = [stick.botId, stick.threadId];
    const thread = await prisma.thread.findUniqueOrThrow({ where: { id: threadId } });
    [userId, spaceId] = [thread.userId, thread.spaceId];
  }, 600_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  it("the engine makes both tables when it starts", async () => {
    const rows = (await handles.sql(
      `SELECT table_name FROM information_schema.tables WHERE table_name IN ('sticks_run_examples', 'sticks_eval_cases') ORDER BY table_name`,
    )) as Array<{ table_name: string }>;
    expect(rows.map((r) => r.table_name)).toEqual(["sticks_eval_cases", "sticks_run_examples"]);
  });

  it("a good run is saved by reference only, and read back into the same person's next like request", async () => {
    const run = await seedRun({ ask: "Make an invoice for Thandi Stores for 20 crates", reply: "Done: invoice SINV-104 for Thandi Stores, due 30 December.", steps: invoiceSteps });
    expect((await finished(run)).kind).toBe("good");

    const row = await exampleRow(run.runId);
    expect(row).toMatchObject({
      space_id: spaceId,
      bot_id: botId,
      user_id: userId,
      thread_id: threadId,
      roles: ["Sales User"],
      tools: ["pulsar_sales_customer_find", "pulsar_sales_invoice_create"],
      ask_message_id: run.askId,
      reply_message_id: run.replyId,
      score: 0,
      used: 0,
      dropped: false,
    });
    expect(row!.steps).toEqual([
      { tool: "pulsar_sales_customer_find", keys: ["name"], failed: false },
      { tool: "pulsar_sales_invoice_create", keys: ["customer", "items", "due_date"], failed: false },
    ]);
    // No words a person or a Stick wrote are in the row.
    expect(JSON.stringify(row)).not.toMatch(/Thandi|crates|SINV/);

    const note = await nextRun("Make an invoice for Bongi Spaza for 5 crates");
    expect(note).toContain(EXAMPLES_HEADING);
    expect(note).toContain('Asked: "Make an invoice for Thandi Stores for 20 crates"');
    expect(note).toContain("Steps: pulsar_sales_customer_find (name) → pulsar_sales_invoice_create (customer, items, due_date).");
    expect(note).toContain('Answered: "Done: invoice SINV-104 for Thandi Stores, due 30 December."');
    // The use count is written after the note is made, without holding the run up.
    await expect.poll(async () => (await exampleRow(run.runId))!.used, { timeout: 5_000 }).toBe(1);
  });

  it("an unrelated request, another person or another space gets no example", async () => {
    expect(await nextRun("What is the weather in Durban tomorrow")).toBeUndefined();
    expect(await nextRun("Make an invoice for Bongi Spaza for 5 crates", { userId: "someone-else" })).toBeUndefined();
    expect(await nextRun("Make an invoice for Bongi Spaza for 5 crates", { spaceId: "another-space" })).toBeUndefined();
  });

  it("another Stick in the same role sees the example; a Stick in another role does not", async () => {
    const sameRole = await newStick("Sales two", "Sales User");
    const otherRole = await newStick("Stock", "Stock User");
    expect(await nextRun("Make an invoice for Bongi Spaza for 5 crates", { botId: sameRole.botId })).toContain("Thandi Stores");
    expect(await nextRun("Make an invoice for Bongi Spaza for 5 crates", { botId: otherRole.botId })).toBeUndefined();
  });

  it("a run whose request has no source message takes the person's last message before it", async () => {
    const run = await seedRun({ ask: "Find the customer Mpho Hardware please", reply: "Found Mpho Hardware, customer C-9.", steps: [{ tool: "pulsar_sales_customer_find", args: { name: "Mpho" } }], source: false });
    expect((await finished(run)).kind).toBe("good");
    expect((await exampleRow(run.runId))!.ask_message_id).toBe(run.askId);
  });

  it("a thumbs-up ranks the example higher, a thumbs-down drops it", async () => {
    const run = await seedRun({ ask: "Send the statement to Lerato Traders for November", reply: "Sent the November statement to Lerato Traders.", steps: [{ tool: "pulsar_sales_statement_send", args: { customer: "C-3", month: "2026-11" } }] });
    await finished(run);
    // Reply feedback names an event of the run (reply-feedback.ts reads events, not messages).
    const event = await prisma.event.create({ data: { spaceId, threadId, botId, seq: 900_001, type: "message", payload: {}, runId: run.runId } });
    await voteOnExample(handles.sql, event.id, 1);
    expect((await exampleRow(run.runId))!.score).toBe(1);
    expect(await nextRun("Send the statement to Lerato Traders for December")).toContain("Lerato Traders for November");
    await voteOnExample(handles.sql, event.id, -1);
    expect((await exampleRow(run.runId))!.dropped).toBe(true);
    expect(await nextRun("Send the statement to Lerato Traders for December")).toBeUndefined();
  });

  it("a reply the number guard sent back is no example, whichever writes first", async () => {
    const before = await seedRun({ ask: "Work out the total owed by Sipho Cash and Carry", reply: "Sipho Cash and Carry owes R 12 400.", steps: [{ tool: "pulsar_accounts_balance_get", args: { party: "C-4" } }] });
    await recordHarnessEvent(handles.sql, { kind: "number_guard", stick: botId, thread: "elsewhere", run: before.runId, reason: "12400" });
    await finished(before);
    expect(await exampleRow(before.runId)).toBeUndefined();

    const after = await seedRun({ ask: "Work out the total owed by Zola Butchery", reply: "Zola Butchery owes R 3 100.", steps: [{ tool: "pulsar_accounts_balance_get", args: { party: "C-5" } }] });
    await finished(after);
    await dropExample(handles.sql, after.runId);
    expect((await exampleRow(after.runId))!.dropped).toBe(true);
  });

  it("a deleted request takes its example with it", async () => {
    const run = await seedRun({ ask: "Book the delivery van for Naledi Stores on Friday", reply: "Booked the van for Naledi Stores on Friday.", steps: [{ tool: "pulsar_stock_delivery_book", args: { customer: "C-6", date: "2026-12-25" } }] });
    await finished(run);
    expect(await nextRun("Book the delivery van for Naledi Stores next week")).toContain("Naledi Stores on Friday");
    await prisma.message.delete({ where: { id: run.askId } });
    expect(await nextRun("Book the delivery van for Naledi Stores next week")).toBeUndefined();
  });

  it("runs that are not clean are not kept", async () => {
    const noTools = await seedRun({ ask: "Say hello to the team", reply: "Hello team!" });
    expect(await finished(noTools)).toEqual({ kind: "skip", why: "no tool steps" });
    const failedCall = await seedRun({ ask: "Make a quote for Thabo Motors", reply: "Made the quote.", steps: [{ tool: "pulsar_sales_quote_create", args: { customer: "C-7" }, failed: true }] });
    expect(await finished(failedCall)).toEqual({ kind: "skip", why: "a tool call failed" });
    const notDone = await seedRun({ ask: "Make a quote for Thabo Motors again", reply: "Stopped.", steps: invoiceSteps, status: "failed" });
    expect(await finished(notDone, "failed")).toEqual({ kind: "skip", why: "run failed" });
    for (const r of [noTools, failedCall, notDone]) expect(await exampleRow(r.runId)).toBeUndefined();
  });

  it("a refused run becomes an eval case, read back with the request through the engine secret only", async () => {
    const stick = await newStick("Accounts", "Accounts User");
    const run = await seedRun({
      ask: "Pay the Eskom bill of R 2 300 from the main account",
      reply: "I could not make the payment.",
      steps: [{ tool: "pulsar_accounts_payment_create", args: { party: "Eskom", amount: 2300 } }],
      stick,
    });
    await recordHarnessEvent(handles.sql, { kind: "tool_failure", stick: stick.botId, thread: stick.threadId, run: run.runId, tool: "pulsar_accounts_payment_create", reason: "invalid_input: paid_from" });
    await recordHarnessEvent(handles.sql, { kind: "would_escalate", stick: stick.botId, thread: stick.threadId, run: run.runId, tool: "pulsar_accounts_payment_create", shadow: true });
    const judged = await finished(run, "completed", stick);
    expect(judged).toEqual({ kind: "failed", failure: { kind: "tool_failure", tool: "pulsar_accounts_payment_create", reason: "invalid_input: paid_from", gaveUp: true } });

    const rows = (await handles.sql(`SELECT * FROM sticks_eval_cases WHERE run_id = $1`, [run.runId])) as Array<Record<string, unknown>>;
    expect(rows[0]).toMatchObject({ bot_id: stick.botId, thread_id: stick.threadId, roles: ["Accounts User"], kind: "tool_failure", gave_up: true, ask_message_id: run.askId });
    expect(JSON.stringify(rows[0])).not.toMatch(/Eskom|2 300/);
    // A failed run is never an example, and a second finish does not add a second case.
    expect(await exampleRow(run.runId)).toBeUndefined();
    await finished(run, "completed", stick);
    expect(((await handles.sql(`SELECT count(*)::int AS n FROM sticks_eval_cases WHERE run_id = $1`, [run.runId])) as Array<{ n: number }>)[0]!.n).toBe(1);

    const sets = await learnedEvalSets(deps, { role: "Accounts User" });
    expect(sets).toHaveLength(1);
    expect(sets[0]!.cases[0]).toMatchObject({
      id: `learned-${run.runId}`,
      turns: [
        "Pay the Eskom bill of R 2 300 from the main account",
        "[Result of your last step] Pulsar refused the pulsar_accounts_payment_create call: the paid_from field is not valid. No tries are left: stop trying.",
      ],
      source: { run: run.runId, failure: "tool_failure", tool: "pulsar_accounts_payment_create" },
    });
    expect(Date.parse(sets[0]!.cases[0]!.source.at)).not.toBeNaN();
    expect(await learnedEvalSets(deps, { role: "Sales User" })).toEqual([]);

    expect((await handles.app.request("/internal/harness/eval-cases")).status).toBe(401);
    const res = await handles.app.request("/internal/harness/eval-cases?days=7&role=Accounts%20User", { headers: { authorization: `Bearer ${ENGINE_SECRET}` } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { sets: Array<{ role: string; cases: Array<{ id: string; turns: string[] }> }> };
    expect(body.sets.map((s) => s.role)).toEqual(["Accounts User"]);
    expect(body.sets[0]!.cases.map((c) => c.id)).toEqual([`learned-${run.runId}`]);
  });

  it("a run saved differently becomes its own kind of case", async () => {
    const run = await seedRun({ ask: "Set the price of crates to R 45", reply: "Updated the price.", steps: [{ tool: "pulsar_stock_item_update", args: { item: "crate", price: 45 } }] });
    await recordHarnessEvent(handles.sql, { kind: "unverified_write", stick: botId, thread: threadId, run: run.runId, tool: "pulsar_stock_item_update", reason: "price" });
    expect((await finished(run)).kind).toBe("failed");
    const sets = await learnedEvalSets(deps, { role: "Sales User" });
    const mine = sets[0]!.cases.find((c) => c.source.run === run.runId)!;
    expect(mine.turns[1]).toBe("[Result of your last step] Pulsar saved the pulsar_stock_item_update call differently from what was sent (price). It is not done as asked.");
  });

  it("each person keeps at most the newest examples, older ones fall out", async () => {
    await handles.sql(
      `INSERT INTO sticks_run_examples (run_id, at, space_id, bot_id, user_id, thread_id, ask_message_id, reply_message_id)
       SELECT 'old-' || n, now() - interval '30 days' - n * interval '1 minute', $1, $2, $3, $4, 'gone', 'gone' FROM generate_series(1, $5::int) AS n`,
      [spaceId, botId, userId, threadId, MAX_EXAMPLES_PER_PERSON],
    );
    const run = await seedRun({ ask: "Make an invoice for Kagiso Supplies for 2 crates", reply: "Done: invoice SINV-120 for Kagiso Supplies.", steps: invoiceSteps });
    await finished(run);
    const count = (sql: string) => handles.sql(sql, [spaceId, userId]).then((r) => (r as Array<{ n: number }>)[0]!.n);
    expect(await count(`SELECT count(*)::int AS n FROM sticks_run_examples WHERE space_id = $1 AND user_id = $2`)).toBe(MAX_EXAMPLES_PER_PERSON);
    expect(await exampleRow(run.runId)).toBeDefined();
    // The oldest made room; the newest of the older ones stay.
    expect(await count(`SELECT count(*)::int AS n FROM sticks_run_examples WHERE space_id = $1 AND user_id = $2 AND run_id LIKE 'old-%'`)).toBeLessThan(MAX_EXAMPLES_PER_PERSON);
    expect(await exampleRow("old-1")).toBeDefined();
    expect(await exampleRow(`old-${MAX_EXAMPLES_PER_PERSON}`)).toBeUndefined();
  });
});
