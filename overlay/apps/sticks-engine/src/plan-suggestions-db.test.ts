import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { asSystem } from "../../../packages/db/src/database/row-security.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { createThreadMessageInTransaction } from "../../../packages/db/src/threads/messages.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { type EngineHandles, startEngine } from "./engine.js";
import { SUGGESTIONS_A_DAY } from "./plan-suggestions.js";
import { openPulsarSession } from "./pulsar-session.js";
import { ensureStickSetup } from "./stick-setup.js";
import { engineUserId, registerTenant, type Tenant } from "./tenants.js";

// Suggested answers for "Set up this business" (Ray 2027-01-02), on a real Postgres, through the app's own route. The model
// gateway is a stand-in that answers as Anthropic does. Made-up people.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials. Kept apart from the header prefix so the header is built, not written out.
const ENGINE_SECRET = "engine-secret-for-tests-" + "0102";
const AUTH_SECRET = "auth-secret-for-tests-" + "0102-0102-0102";
const PUBLIC_KEY = Buffer.alloc(32, 7).toString("base64");
const CHEAPEST = "claude-haiku-5-5";

describe("suggested answers for a business's plan", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  let gateway: Server;
  const before = { url: process.env.STICKS_GATEWAY_URL, dir: process.env.STICKS_SECRETS_DIR };
  const bearers: Record<string, string> = {};
  const tenants: Record<string, Tenant> = {};
  const sticks: Record<string, { id: string; threadId: string; spaceId: string; userId: string }> = {};
  let asked: Array<{ model: string; prompt: string }> = [];
  let answer = "{}";

  const hire = async (tenant: string, name: string, userId: string) => {
    const id = randomUUID();
    const { spaceId } = tenants[tenant]!;
    await handles.sql(
      `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, 'Works', '', '#A97EFE', now(), now())`,
      [id, spaceId, userId, name],
    );
    await ensureStickSetup(handles.sql, { id, spaceId, userId });
    const thread = await prisma.thread.findFirstOrThrow({ where: { botId: id } });
    sticks[name] = { id, threadId: thread.id, spaceId, userId };
  };
  const say = async (stick: string, text: string, userId = sticks[stick]!.userId) => {
    const { threadId } = sticks[stick]!;
    await prisma.$transaction((tx) =>
      createThreadMessageInTransaction(tx as never, { threadId, role: "user", authorUserId: userId, blocks: [{ kind: "text", text }] } as never),
    );
  };
  const ask = (who: string | undefined, body: unknown) =>
    handles.app.request("/internal/plan-suggestions", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, ...(who ? { authorization: `Bearer ${bearers[who]}` } : {}) },
      body: JSON.stringify(body),
    });
  /** Counting never holds a Stick up, so it lands a moment after the answer. */
  const settled = () => new Promise((done) => setTimeout(done, 300));
  beforeAll(async () => {
    gateway = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        if (req.url !== "/anthropic/v1/messages") {
          res.statusCode = 404;
          return res.end("{}");
        }
        const body = JSON.parse(raw) as { model: string; messages: Array<{ content: string }> };
        asked.push({ model: body.model, prompt: body.messages[0]!.content });
        res.end(JSON.stringify({ content: [{ type: "text", text: answer }], usage: { input_tokens: 400_000, output_tokens: 1_000 } }));
      });
    });
    await new Promise<void>((done) => gateway.listen(0, "127.0.0.1", done));
    const gatewayUrl = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`;
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-on-us-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    await writeFile(join(secrets, "gateway_key"), "gateway-key-for-tests");
    dataDir = await mkdtemp(join(tmpdir(), "sticks-on-us-data-"));
    process.env.STICKS_GATEWAY_URL = gatewayUrl;
    process.env.STICKS_SECRETS_DIR = secrets;
    handles = await startEngine({
      env: {
        STICKS_DATABASE_URL: uri.toString(),
        STICKS_SHARED_ENGINE: "1",
        STICKS_GATEWAY_URL: gatewayUrl,
        STICKS_AUTO_MODELS: "anthropic/claude-haiku-5-5,anthropic/claude-sonnet-5-5,anthropic/claude-opus-5-5",
      },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN },
    });
    prisma = asSystem(handles.prisma);
    for (const [tenant, site] of [["hub", "platform.usesticks.com"], ["acme", "acme.usesticks.com"], ["globex", "globex.usesticks.com"]] as const) {
      tenants[tenant] = await registerTenant(handles.sql, { tenant, site, company: tenant, publicKey: PUBLIC_KEY });
    }
    for (const [tenant, user, stick] of [["acme", "ann@acme.co", "Sam"], ["globex", "gus@globex.co", "Thabo"], ["acme", "cleo@acme.co", "Cleo"]] as const) {
      const t = tenants[tenant]!;
      const userId = engineUserId(t, user);
      const s = await openPulsarSession(handles.sql, { user, role: stick === "Cleo" ? "member" : "owner", tenant, guest: false }, AUTH_SECRET, new Date(), {
        orgId: t.orgId, spaceId: t.spaceId, userId, userPrefix: t.userPrefix, platform: t.platform,
      });
      bearers[stick] = s.bearer;
      await hire(tenant, stick, userId);
    }
  }, 600_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await new Promise((done) => gateway.close(done));
    for (const [name, value] of [["STICKS_GATEWAY_URL", before.url], ["STICKS_SECRETS_DIR", before.dir]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  const ASK = {
    open: [
      { key: "primary_products", question: "What does it sell?", how: "idea" },
      { key: "key_suppliers", question: "Who are the suppliers?", how: "said" },
    ],
    known: { "Trading Name": "Acme" },
  };

  it("with only a name to go by, no model is asked", async () => {
    await say("Sam", "Hi");
    const r = await ask("Sam", ASK);
    expect([r.status, await r.json(), asked]).toEqual([200, { suggestions: {} }, []]);
  });

  it("goes by what this owner wrote in this business, and by nothing of anybody else", async () => {
    await say("Sam", "We bake bread for the guesthouses in town, and our flour comes from Golden Mill. Account 6212345678.");
    await say("Cleo", "Cleo wrote that we sell shoes");
    await say("Thabo", "Globex makes rockets for everybody");
    answer = JSON.stringify({ primary_products: { answer: "Fresh bread for guesthouses.", quote: "We bake bread for the guesthouses" }, key_suppliers: { answer: "Golden Mill", quote: "" } });
    const r = await ask("Sam", ASK);
    expect(await r.json()).toEqual({ suggestions: { primary_products: { answer: "Fresh bread for guesthouses.", from: "chat" }, key_suppliers: { answer: "Golden Mill", from: "chat" } } });
    expect(asked.map((a) => a.model)).toEqual([CHEAPEST]);
    expect(asked[0]!.prompt).toContain("flour comes from Golden Mill");
    for (const other of ["shoes", "rockets", "6212345678"]) expect(asked[0]!.prompt).not.toContain(other);
    await settled();
    expect(await handles.sql(`SELECT org_id, kind, calls FROM sticks_uncharged_calls`)).toEqual([{ org_id: tenants.acme!.orgId, kind: "plan_suggestions", calls: 1 }]);
  });

  it("only the owner, signed in", async () => {
    asked = [];
    expect([(await ask(undefined, ASK)).status, (await ask("Cleo", ASK)).status]).toEqual([401, 403]);
    expect(asked).toEqual([]);
  });

  it("an answer that says nothing usable is no error, and a day has an end, for this business alone", async () => {
    answer = "I don't know";
    expect(await (await ask("Sam", ASK)).json()).toEqual({ suggestions: {} });
    await settled();
    await handles.sql(`UPDATE sticks_uncharged_calls SET calls = $1`, [SUGGESTIONS_A_DAY]);
    asked = [];
    expect((await ask("Sam", ASK)).status).toBe(429);
    expect(asked).toEqual([]);
    expect((await ask("Thabo", { ...ASK, known: { Industry: "Rockets" } })).status).toBe(200);
    expect(asked[0]!.prompt).not.toContain("guesthouses");
  });
});
