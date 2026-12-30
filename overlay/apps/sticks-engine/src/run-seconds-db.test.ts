import { randomBytes, randomUUID } from "node:crypto";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { asSystem } from "../../../packages/db/src/database/row-security.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { type EngineHandles, startEngine } from "./engine.js";
import { setTenantPulsar } from "./pulsar-link.js";
import { openPulsarSession } from "./pulsar-session.js";
import { stickUserName } from "./pulsar-signing.js";
import { saveStickToken } from "./stick-pulsar-accounts.js";
import { ensureStickSetup } from "./stick-setup.js";
import { engineUserId, registerTenant, type Tenant } from "./tenants.js";

// How long OUR part of an answer takes (Ray 2026-12-28: "Measure it"): a message goes in by the app's own route, the real
// engine works on a real Postgres, and the AI is a stand-in that answers at once. So every second here is ours. Pulsar is a
// stand-in too: it answers at once, and in the last part 200 ms late, which shows how often an answer waits for it in a row. All people and words are made up. It prints the seconds, and fails only when an answer
// takes so long that something is wrong.
const ORIGIN = "http://127.0.0.1:5173";
const ENGINE_SECRET = "engine-secret-for-tests-" + "1228";
const AUTH_SECRET = "auth-secret-for-tests-" + "1228-1228-1228";
const PUBLIC_KEY = Buffer.alloc(32, 7).toString("base64");
const WANTED = ["pulsar_find", "calculate", "board_tickets"];
const ARGS: Record<string, unknown> = { pulsar_find: { doctype: "Customer", query: "Thandi" }, calculate: { expression: "2+2" }, board_tickets: {} };

type Call = { at: number; end: number; model: string; streamed: boolean; bytes: number; tools: string[]; rounds: number };
type Row = { kind: string; total: number; accepted: number; prepare: number; between: number; finish: number; cpu: number; queries: number; database: number; calls: number };

const middle = (list: number[], at = 0.5) => [...list].sort((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * at))] ?? 0;

describe("our own seconds of an answer", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  let gateway: Server;
  let pulsar: Server;
  let front: Server;
  let tenant: Tenant;
  let bearer = "";
  let stick = "";
  let thread = "";
  let frontUrl = "";
  let calls: Call[] = [];
  let pulsarCalls = 0;
  let hubWait = 0;
  let hub: Array<{ what: string; at: number }> = [];
  const inARow: string[] = [];
  const database = { n: 0, ms: 0 };
  const rows: Row[] = [];

  const listen = async (server: Server) => {
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  const stream = (res: ServerResponse, model: string, block: { text: string } | { tool: string; input: unknown }) => {
    const send = (event: string, data: Record<string, unknown>) => res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
    res.setHeader("content-type", "text/event-stream");
    send("message_start", { message: { id: `msg_${randomUUID()}`, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1000, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
    if ("tool" in block) {
      send("content_block_start", { index: 0, content_block: { type: "tool_use", id: `toolu_${randomBytes(6).toString("hex")}`, name: block.tool, input: {} } });
      send("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
    } else {
      send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
      send("content_block_delta", { index: 0, delta: { type: "text_delta", text: block.text } });
    }
    send("content_block_stop", { index: 0 });
    send("message_delta", { delta: { stop_reason: "tool" in block ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 20 } });
    send("message_stop", {});
    res.end();
  };

  /** One message, from the press on send to the saved answer. */
  const ask = async (kind: string, text: string) => {
    calls = [];
    hub = [];
    const [n, ms, cpu, start] = [database.n, database.ms, process.cpuUsage(), performance.now()];
    const sent = await fetch(`${frontUrl}/rpc/threads/send`, {
      method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, authorization: `Bearer ${bearer}` },
      body: JSON.stringify({ json: { botId: stick, text } }),
    });
    const said = await sent.text();
    expect(sent.status, said).toBeLessThan(400);
    const accepted = performance.now() - start;
    const runId = (JSON.parse(said) as { json: { runId: string } }).json.runId;
    let run = await prisma.run.findUnique({ where: { id: runId } });
    while (!run || !["completed", "failed", "cancelled"].includes(run.status)) {
      if (performance.now() - start > 60_000) throw new Error(`the run did not end: ${run?.status}`);
      await new Promise((done) => setTimeout(done, 25));
      run = await prisma.run.findUnique({ where: { id: runId } });
    }
    expect(run.status, run.error ?? "").toBe("completed");
    const total = run.completedAt!.getTime() - (performance.timeOrigin + start);
    const turns = calls.filter((c) => c.streamed);
    const used = process.cpuUsage(cpu);
    rows.push({
      kind, total, accepted, prepare: turns[0]!.at - start,
      between: turns.slice(1).reduce((sum, c, i) => sum + c.at - turns[i]!.end, 0) / Math.max(1, turns.length - 1),
      finish: run.completedAt!.getTime() - (performance.timeOrigin + turns.at(-1)!.end),
      cpu: (used.user + used.system) / 1000, queries: database.n - n, database: database.ms - ms, calls: calls.length,
    });
    if (kind.startsWith("hub")) {
      const before = hub.filter((h) => h.at < turns[0]!.at).map((h) => `${Math.round(h.at - start)} ms ${h.what}`);
      inARow.push(`- ${kind}: ${before.length} calls to Pulsar before the AI (${before.join("; ")}), ${hub.length - before.length} after`);
    }
    // What the engine does after an answer is not the next one's.
    await new Promise((done) => setTimeout(done, 400));
  };

  /** A Stick that nobody has talked to yet, so nothing about it is kept from before. */
  const newStick = async () => {
    const userId = engineUserId(tenant, "ann@acme.co");
    stick = randomUUID();
    await handles.sql(
      `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "modelProvider", "modelId", "createdAt", "updatedAt")
       VALUES ($1, $2, $3, 'Lebo', 'Works', '', '#A97EFE', 'anthropic', 'claude-sonnet-5-5', now(), now())`,
      [stick, tenant.spaceId, userId],
    );
    await ensureStickSetup(handles.sql, { id: stick, spaceId: tenant.spaceId, userId });
    await saveStickToken(handles.sql, stick, stickUserName(stick), `stk_${stick}`, ENGINE_SECRET);
    thread = (await prisma.thread.findFirstOrThrow({ where: { botId: stick } })).id;
  };

  beforeAll(async () => {
    gateway = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const at = performance.now();
        const url = req.url ?? "";
        const json = (body: unknown, status = 200) => { res.statusCode = status; res.setHeader("content-type", "application/json"); res.end(JSON.stringify(body)); };
        if (url === "/anthropic/v1/messages/count_tokens") return json({ input_tokens: 900 });
        if (!url.startsWith("/anthropic/v1/messages")) return json({}, 404);
        const body = JSON.parse(raw) as { model: string; stream?: boolean; tools?: Array<{ name: string }>; messages: Array<{ role: string; content: unknown }> };
        const tools = (body.tools ?? []).map((t) => t.name);
        // The tools this turn has had: what came after the person's last own words.
        const lastAsk = body.messages.map((m) => m.role === "user" && !JSON.stringify(m.content).includes('"tool_result"')).lastIndexOf(true);
        const rounds = body.messages.slice(lastAsk).filter((m) => m.role === "user" && JSON.stringify(m.content).includes('"tool_result"')).length;
        const call: Call = { at, end: at, model: body.model, streamed: Boolean(body.stream), bytes: raw.length, tools, rounds };
        calls.push(call);
        res.on("finish", () => (call.end = performance.now()));
        if (!body.stream) return json({ content: [{ type: "text", text: "haiku" }], usage: { input_tokens: 10, output_tokens: 1 } });
        const wants = JSON.stringify(body.messages[lastAsk]?.content ?? "").includes("USE TOOLS");
        const next = wants ? WANTED.map((w) => tools.find((t) => t === w || t.endsWith(`__${w}`) || t.endsWith(`_${w}`))).filter(Boolean)[rounds] : undefined;
        if (next) return stream(res, body.model, { tool: next, input: ARGS[WANTED.find((w) => next.endsWith(w))!] });
        return stream(res, body.model, { text: "All good, it is on your list." });
      });
    });
    pulsar = createServer((req, res) => {
      pulsarCalls++;
      const at = performance.now();
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const cmd = /"(?:cmd|method)":\s*"([\w./-]+)"/.exec(raw)?.[1];
        hub.push({ what: `${(req.url ?? "").split("?")[0]}${cmd ? ` ${cmd}` : ""}`, at });
        setTimeout(() => {
          res.setHeader("content-type", "application/json");
          const credits = (req.url ?? "").includes("/credits/");
          res.end(JSON.stringify(credits ? { ok: true, block_micros: 5_000_000, balance_micros: 90_000_000, used_percent: 5 } : req.url === "/sticks/directors" ? { ok: true } : { message: {} }));
        }, hubWait);
      });
    });
    const gatewayUrl = await listen(gateway);
    const pulsarUrl = await listen(pulsar);
    pg = await startPostgres();
    // Each question to the database, counted.
    // @ts-ignore no types by this path
    const driver = (await import("../../../packages/db/node_modules/pg/lib/index.js")) as { default: { Client: { prototype: { query: (...a: unknown[]) => unknown } } } };
    const proto = driver.default.Client.prototype;
    const query = proto.query;
    proto.query = function (this: unknown, ...a: unknown[]) {
      const from = performance.now();
      const answer = query.apply(this, a);
      database.n++;
      if (answer && typeof (answer as Promise<unknown>).then === "function") {
        const done = () => void (database.ms += performance.now() - from);
        (answer as Promise<unknown>).then(done, done);
      }
      return answer;
    };
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-seconds-secrets-"));
    for (const [name, value] of [["db_password", password], ["content_key", randomBytes(32).toString("base64")], ["engine_secret", ENGINE_SECRET], ["gateway_key", "gateway-key-for-tests"]]) await writeFile(join(secrets, name!), value!);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-seconds-data-"));
    const auto = "anthropic/claude-haiku-5-5,anthropic/claude-sonnet-5-5,anthropic/claude-opus-5-5";
    for (const [name, value] of [["STICKS_GATEWAY_URL", gatewayUrl], ["STICKS_SECRETS_DIR", secrets], ["STICKS_AUTO_MODELS", auto], ["LOG_LEVEL", "warn"]]) vi.stubEnv(name!, value!);
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString(), STICKS_ENGINE_URL: "https://engine.example.com", STICKS_PULSAR_URL: pulsarUrl, STICKS_GATEWAY_URL: gatewayUrl, STICKS_AUTO_MODELS: auto, STICKS_MODEL_LOOK: "off", STICKS_SHARED_ENGINE: "1", STICKS_PULSAR_WEB_PORT: new URL(pulsarUrl).port },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "pi", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN, authSecret: AUTH_SECRET },
    });
    prisma = asSystem(handles.prisma);
    front = createServer((req, res) => {
      const parts: Buffer[] = [];
      req.on("data", (c: Buffer) => parts.push(c));
      req.on("end", () => {
        void (async () => {
          const headers = Object.fromEntries(Object.entries(req.headers).filter((h): h is [string, string] => typeof h[1] === "string"));
          const answer = await handles.app.request(req.url!, { method: req.method!, headers, ...(parts.length ? { body: Buffer.concat(parts).toString() } : {}) });
          res.statusCode = answer.status;
          res.setHeader("content-type", answer.headers.get("content-type") ?? "application/json");
          res.end(await answer.text());
        })();
      });
    });
    frontUrl = await listen(front);
    vi.stubEnv("API_PORT", new URL(frontUrl).port);
    tenant = await registerTenant(handles.sql, { tenant: "acme", site: "acme.usesticks.com", company: "Acme", publicKey: PUBLIC_KEY });
    await setTenantPulsar(handles.sql, "acme", pulsarUrl);
    const userId = engineUserId(tenant, "ann@acme.co");
    bearer = (await openPulsarSession(handles.sql, { user: "ann@acme.co", role: "owner", tenant: "acme", guest: false } as never, AUTH_SECRET, new Date(), {
      orgId: tenant.orgId, spaceId: tenant.spaceId, userId, userPrefix: tenant.userPrefix, platform: tenant.platform,
    })).bearer;
    await newStick();
  }, 600_000);

  afterAll(async () => {
    const lines = ["| What | answers | ours, all | taken in | getting ready, to the AI's door | between two AI calls, tool included | after the last word | processor | database questions | their time added up | AI calls |", "|---|---|---|---|---|---|---|---|---|---|---|"];
    for (const kind of new Set(rows.map((r) => r.kind))) {
      const of = rows.filter((r) => r.kind === kind);
      const ms = (key: keyof Row) => `${Math.round(middle(of.map((r) => r[key] as number)))} (${Math.round(middle(of.map((r) => r[key] as number), 0.9))}) ms`;
      lines.push(`| ${kind} | ${of.length} | ${ms("total")} | ${ms("accepted")} | ${ms("prepare")} | ${ms("between")} | ${ms("finish")} | ${ms("cpu")} | ${Math.round(middle(of.map((r) => r.queries)))} | ${ms("database")} | ${middle(of.map((r) => r.calls))} |`);
    }
    lines.push("", `What goes to the AI: ${Math.round(Math.max(0, ...calls.map((c) => c.bytes)) / 1024)} KB with ${Math.max(0, ...calls.map((c) => c.tools.length))} tools. Calls to Pulsar in all: ${pulsarCalls}. The middle one, and in brackets the slow 1 in 10.`);
    lines.push("", ...inARow);
    process.stdout.write(`${lines.join("\n")}\n`);
    if (process.env.STICKS_SECONDS_FILE) await appendFile(process.env.STICKS_SECONDS_FILE, `${lines.join("\n")}\n`);
    vi.unstubAllEnvs();
    await handles?.stop();
    await pg?.stop();
    for (const server of [gateway, pulsar, front]) await new Promise((done) => server.close(done));
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  it("a short chat, a turn with tools, and both in a long chat", async () => {
    await ask("the very first after a start", "Good morning");
    for (let n = 0; n < 8; n++) await ask("short chat", `Add milk ${n} to my list`);
    for (let n = 0; n < 6; n++) await ask("with tools", `USE TOOLS ${n}`);
    // A long chat: 300 older messages of 600 letters.
    const { seq } = (await prisma.message.findFirstOrThrow({ where: { threadId: thread }, orderBy: { seq: "desc" } }));
    for (let n = 1; n <= 300; n++) {
      const blocks = [{ kind: "text", text: `${n} ${"a made-up line about desks and chairs ".repeat(16)}` }];
      await prisma.message.create({ data: { threadId: thread, seq: seq + n, role: n % 2 ? "user" : "bot", blocks, ...(n % 2 ? {} : { botId: stick }) } as never });
    }
    await prisma.thread.update({ where: { id: thread }, data: { nextMessageSeq: seq + 301 } as never });
    for (let n = 0; n < 6; n++) await ask("short, in a long chat", `Add bread ${n} to my list`);
    for (let n = 0; n < 6; n++) await ask("with tools, in a long chat", `USE TOOLS again ${n}`);
    // The first message to a Stick after a quiet time against the next one, with Pulsar at once and 200 ms late.
    for (const wait of [0, 200]) {
      hubWait = wait;
      for (let n = 0; n < 4; n++) {
        await newStick();
        await ask(`hub ${wait} ms late, first message`, "Good morning");
        await ask(`hub ${wait} ms late, the next one`, "Add milk to my list");
      }
    }
    expect(middle(rows.filter((r) => r.kind === "short chat").map((r) => r.total))).toBeLessThan(10_000);
  }, 600_000);
});
