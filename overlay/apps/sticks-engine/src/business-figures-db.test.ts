// The business's figures in a real run, on a real database with the whole engine (business-figures.ts, record-answers.ts,
// patch 0171). The model is a stand-in that makes the calls a test gives it, and Pulsar is one that holds twenty invoices.
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runContinueJob } from "../../../packages/adapter-kit/src/index.ts";
import { InMemoryRealtimeFanout } from "../../../packages/adapters/src/index.ts";
import { asSystem, runAsSystem } from "../../../packages/db/src/database/row-security.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { FIGURES_CMD } from "./business-figures.js";
import { type EngineHandles, startEngine } from "./engine.js";
import { ensureMorningBrief } from "./lead-stick.js";
import { ensureNewBusinessTeam } from "./new-business-chief.js";
import { setTenantPulsar } from "./pulsar-link.js";
import { openPulsarSession } from "./pulsar-session.js";
import { ensureStickAccounts } from "./stick-account-ensure.js";
import { tenderAskStore } from "./tender-ask-store.js";
import { engineUserId, registerTenant } from "./tenants.js";

const AUTH_SECRET = "auth-secret-for-tests-1339-1339-1339";
const ENGINE_SECRET = "engine-secret-for-tests-1339";
const FIGURES = { business: "Acme", currency: "ZAR", today: "2027-01-02", sales: { this_month_so_far: 1234.5 }, owed_to_us: { total: 900 } };
const INVOICES = Array.from({ length: 20 }, (_, i) => ({
  doctype: "Sales Invoice", name: `SINV-${String(i + 1).padStart(5, "0")}`, docstatus: 1, status: "Paid", customer: `Customer ${i}`, grand_total: `${i + 1}00.00`, outstanding_amount: "0.00",
  contact_email: null, ...Object.fromEntries(Array.from({ length: 60 }, (_, n) => [`some_empty_field_of_the_form_${n}`, n % 2 ? null : "0.00"])),
}));

type Body = { model: string; stream?: boolean; system: Array<{ text: string }> | string; tools?: Array<{ name: string }>; messages: Array<{ role: string; content: Array<{ type: string; content?: string }> }> };
type Chief = { routine: string; prompt: string; botId: string; spaceId: string; userId: string };

describe("a brief and a question about the business, in real runs", () => {
  let pg: DisposablePostgres;
  let handles: EngineHandles;
  let chief: Chief;
  const servers: Server[] = [];
  const bodies: Body[] = [];
  const asked: Array<{ url: string; cmd: string; payload: unknown; by: string }> = [];
  let steps: Array<[string, unknown]> = [];
  let dirs: string[] = [];

  const serve = async (answer: (req: { method: string; url: string; headers: Record<string, string> }, raw: Buffer, res: ServerResponse) => void | Promise<void>): Promise<string> => {
    const server = createServer((req, res) => {
      const parts: Buffer[] = [];
      req.on("data", (c) => parts.push(c));
      req.on("end", () => void answer({ method: req.method ?? "GET", url: req.url ?? "", headers: req.headers as Record<string, string> }, Buffer.concat(parts), res));
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    servers.push(server);
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  const json = (res: ServerResponse, body: unknown, status = 200) => {
    res.statusCode = status;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(body));
  };
  /** One answer of the model: a tool call, or the words that end the run. */
  const stream = (res: ServerResponse, model: string, step: [string, unknown] | undefined) => {
    const send = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    const usage = { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    res.setHeader("content-type", "text/event-stream");
    send("message_start", { message: { id: `msg_${randomUUID()}`, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage } });
    send("content_block_start", { index: 0, content_block: step ? { type: "tool_use", id: `toolu_${randomBytes(6).toString("hex")}`, name: step[0], input: {} } : { type: "text", text: "" } });
    send("content_block_delta", { index: 0, delta: step ? { type: "input_json_delta", partial_json: JSON.stringify(step[1]) } : { type: "text_delta", text: "Done." } });
    send("content_block_stop", { index: 0 });
    send("message_delta", { delta: { stop_reason: step ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } });
    send("message_stop", {});
    res.end();
  };

  beforeAll(async () => {
    const gateway = await serve((req, raw, res) => {
      if (req.url === "/anthropic/v1/messages/count_tokens") return json(res, { input_tokens: 900 });
      if (!req.url.startsWith("/anthropic/v1/messages")) return json(res, {}, 404);
      const body = JSON.parse(raw.toString()) as Body;
      if (!body.stream) return json(res, { content: [{ type: "text", text: "no" }], usage: { input_tokens: 1, output_tokens: 1 } });
      bodies.push(body);
      stream(res, body.model, steps.shift());
    });
    const pulsar = await serve((req, raw, res) => {
      const body = JSON.parse(raw.toString() || "{}") as { stick?: string; cmd?: string; payload?: unknown };
      if (req.url === "/sticks/account") return json(res, { ok: true, user: `${body.stick}@sticks.local`, token: `stk_${body.stick}` });
      asked.push({ url: req.url, cmd: body.cmd ?? "", payload: body.payload, by: JSON.stringify(req.headers) });
      if (req.url.startsWith("/api/resource/")) return json(res, { data: INVOICES });
      json(res, { message: body.cmd === FIGURES_CMD ? FIGURES : (body.cmd ?? "").endsWith(".status") ? { connected: false } : {} });
    });
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    dirs = [await mkdtemp(join(tmpdir(), "sticks-figures-secrets-")), await mkdtemp(join(tmpdir(), "sticks-figures-data-"))];
    const [secrets, dataDir] = dirs as [string, string];
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "gateway_key"), "gateway-key-for-tests");
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    // The run asks the engine for its tools over loopback, as in production.
    const front = await serve(async (req, raw, res) => {
      const r = await handles.app.request(req.url, { method: req.method, headers: req.headers, ...(raw.length ? { body: new Uint8Array(raw) } : {}) });
      json(res, await r.json().catch(() => ({})), r.status);
    });
    Object.assign(process.env, { STICKS_GATEWAY_URL: gateway, STICKS_SECRETS_DIR: secrets, API_PORT: new URL(front).port });
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString(), STICKS_GATEWAY_URL: gateway, STICKS_PULSAR_URL: pulsar, STICKS_ENGINE_URL: "https://engine.example.com", STICKS_MODEL_LOOK: "off" },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "pi", signupsEnabled: "true", webOrigin: "http://127.0.0.1:5173", authUrl: "http://127.0.0.1:5173" },
    });
    const tenant = await registerTenant(handles.sql, { tenant: "acme", site: "acme.usesticks.com", company: "Acme", publicKey: Buffer.alloc(32, 7).toString("base64") });
    await setTenantPulsar(handles.sql, "acme", pulsar);
    const userId = engineUserId(tenant, "ann@acme.co");
    await openPulsarSession(handles.sql, { user: "ann@acme.co", role: "owner", tenant: "acme", guest: false } as never, AUTH_SECRET, new Date(), { orgId: tenant.orgId, spaceId: tenant.spaceId, userId, userPrefix: tenant.userPrefix, platform: tenant.platform });
    await ensureNewBusinessTeam(handles.sql, tenant, userId);
    await ensureStickAccounts(handles.sql, ENGINE_SECRET);
    await ensureMorningBrief(handles.sql, (async () => "Africa/Johannesburg") as never, async () => {});
    [chief] = (await handles.sql(`SELECT r.id AS routine, r.prompt, r."botId", b."spaceId", b."userId" FROM routines r JOIN bots b ON b.id = r."botId" WHERE r.name = 'Morning brief'`, [])) as [Chief];
  }, 900_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    for (const s of servers) s.close();
    for (const d of dirs) await rm(d, { recursive: true, force: true });
  });

  /** One whole run: its brief, or a question of its owner's. */
  const run = async (calls: Array<[string, unknown]>, question?: string) => {
    steps = calls;
    bodies.length = asked.length = 0;
    const since = new Date();
    const store = tenderAskStore({ prisma: handles.prisma, realtime: new InMemoryRealtimeFanout(), enqueue: (id: string) => handles.jobs.enqueue(runContinueJob(id)).then(() => undefined) } as never);
    await runAsSystem("test", () => store.startStick({ id: chief.botId, spaceId: chief.spaceId, userId: chief.userId } as never, question ?? chief.prompt, Boolean(question), question ? undefined : chief.routine));
    const prisma = asSystem(handles.prisma);
    for (let i = 0; i < 600; i++) {
      const row = await prisma.run.findFirst({ where: { botId: chief.botId, createdAt: { gte: since } }, orderBy: { createdAt: "desc" } });
      if (row && ["completed", "failed", "cancelled"].includes(row.status)) {
        expect(row.status).toBe("completed");
        break;
      }
      await new Promise((done) => setTimeout(done, 100));
    }
    const last = bodies.at(-1)!;
    return {
      system: typeof bodies[0]!.system === "string" ? bodies[0]!.system : bodies[0]!.system.map((s) => s.text).join(""),
      tools: (last.tools ?? []).map((t) => t.name),
      results: last.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((c) => c.type === "tool_result").map((c) => String(c.content)),
    };
  };
  const figuresAsked = () => asked.filter((a) => a.cmd === FIGURES_CMD);

  it("the morning brief has the figures before it starts, and a list of invoices comes short and says how many it holds", async () => {
    const r = await run([["use_tool", { name: "pulsar_find", arguments: { area: "accounts", doctype: "Sales Invoice", order_by: "posting_date desc" } }]]);
    expect(r.system).toContain('"this_month_so_far":1234.5');
    expect(figuresAsked()).toHaveLength(1);
    expect(figuresAsked()[0]!.by).toContain("ann@acme.co");
    const [list] = r.results.map((t) => JSON.parse(t) as { records: number; data: unknown[]; same_in_all: unknown; maybe_more: string });
    expect(list).toMatchObject({ records: 20, same_in_all: { docstatus: 1, status: "Paid" } });
    expect(list!.data[0]).toEqual({ name: "SINV-00001", customer: "Customer 0", grand_total: "100.00" });
    expect(list!.maybe_more).toContain("start 20");
    expect(asked.find((a) => a.url.startsWith("/api/resource/"))!.url).toContain("order_by=posting_date+desc");
  }, 120_000);

  it("somebody who asks how it goes gets them from one call, and no note comes with their message", async () => {
    const r = await run([["business_figures", {}]], "How are we doing this month?");
    expect(r.system).not.toContain("this_month_so_far");
    expect(r.tools).toContain("business_figures");
    expect(figuresAsked()).toHaveLength(1);
    expect(figuresAsked()[0]!.by).toContain("ann@acme.co");
    expect(JSON.parse(r.results[0]!)).toMatchObject({ sales: { this_month_so_far: 1234.5 }, owed_to_us: { total: 900 } });
  }, 120_000);
});
