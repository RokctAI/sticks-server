import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sticksAskWords } from "../../../packages/adapters/src/approvals/approval-ask.ts";
import { runAsSystem } from "../../../packages/db/src/database/row-security.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { type EngineHandles, startEngine } from "./engine.js";
import { setTenantPulsar } from "./pulsar-link.js";
import { openPulsarSession } from "./pulsar-session.js";
import { ensureStickAccounts } from "./stick-account-ensure.js";
import { tenderAskStore } from "./tender-ask-store.js";
import { engineUserId, registerTenant, type Tenant } from "./tenants.js";

// Queue item 760 on a real Postgres, through the engine's own route for a Stick's tools: a yes for an invoice as the card
// showed it doesn't make a changed one final. A stand-in plays Pulsar. The card's words are the engine's own.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const ENGINE_SECRET = "engine-secret-for-tests-" + "0760";
const AUTH_SECRET = "auth-secret-for-tests-" + "0760-0760-0760";
const PUBLIC_KEY = (generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("base64");
const INVOICE = { name: "INV-0142", doctype: "Sales Invoice", docstatus: 0, customer_name: "Sipho Nkosi", currency: "ZAR", grand_total: 2450 };
const FINAL = "POST /api/resource/Sales%20Invoice/INV-0142/submit";
const STEP = { area: "accounts", doctype: "Sales Invoice", name: "INV-0142" };

describe("a yes counts for the record as it was shown, on a real database (queue item 760)", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let pulsar: Server;
  let tenant: Tenant;
  let bot: { id: string; spaceId: string; userId: string };
  let invoice: Record<string, unknown> = INVOICE;
  let written: string[] = [];

  beforeAll(async () => {
    pulsar = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const body = JSON.parse(raw || "{}") as { stick?: string };
        let out: unknown = { message: { data: invoice } };
        if (req.url === "/sticks/account") out = { ok: true, user: `${body.stick}@sticks.local`, token: `stk_${body.stick}` };
        else if (req.method !== "GET" && req.url?.startsWith("/api/resource/")) written.push(`${req.method} ${req.url}`);
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(out));
      });
    });
    await new Promise<void>((done) => pulsar.listen(0, "127.0.0.1", done));
    const pulsarUrl = `http://127.0.0.1:${(pulsar.address() as AddressInfo).port}`;
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-shown-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-shown-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString(), STICKS_ENGINE_URL: "https://engine.example", STICKS_PULSAR_URL: pulsarUrl },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN, authSecret: AUTH_SECRET },
    });
    tenant = await registerTenant(handles.sql, { tenant: "acme", site: "acme.usesticks.com", company: "Acme", publicKey: PUBLIC_KEY });
    await setTenantPulsar(handles.sql, "acme", pulsarUrl);
    const user = "thabo@acme.co";
    const { bearer } = await openPulsarSession(handles.sql, { user, role: "owner", tenant: "acme", guest: false }, AUTH_SECRET, new Date(), {
      orgId: tenant.orgId, spaceId: tenant.spaceId, userId: engineUserId(tenant, user), userPrefix: tenant.userPrefix, platform: tenant.platform,
    });
    const res = await handles.app.request("/rpc/bots/create", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, authorization: `Bearer ${bearer}` },
      body: JSON.stringify({ json: { name: "bookkeeper", description: "Bookkeeper", instructions: "You keep the books." } }),
    });
    const made = (await res.json()) as { json?: { id: string } };
    expect(res.status, JSON.stringify(made)).toBe(200);
    [bot] = (await handles.sql(`SELECT id, "spaceId", "userId" FROM bots WHERE id = $1`, [made.json!.id])) as [typeof bot];
    await ensureStickAccounts(handles.sql, ENGINE_SECRET);
  }, 900_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await new Promise((done) => pulsar.close(done));
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    invoice = INVOICE;
    written = [];
  });

  const threadId = async () => ((await handles.sql(`SELECT id FROM threads WHERE "botId" = $1`, [bot.id])) as Array<{ id: string }>)[0]!.id;
  const store = () => tenderAskStore({ prisma: handles.prisma, realtime: { publish: async () => {} } as never, enqueue: async () => {} });
  /** The card of the step with the engine's own words, and the owner's yes on it. Answers its run. */
  const asked = async () => {
    const thread = await threadId();
    const words = (await sticksAskWords.write!({ tool: "pulsar_submit", args: STEP, text: "Allow Pulsar submit?", detail: "", reason: "", stick: bot.id, thread, run: "", someoneElse: false }))!;
    const block = { kind: "ask", approvalEffectId: "effect-0760", text: words.text, about: words.about, status: "pending", actions: [{ id: "allow", label: "Allow" }, { id: "deny", label: "Don't allow" }] };
    const card = (await runAsSystem("test", () => store().postBlocks(bot, [block], "test")))!;
    await runAsSystem("test", () => store().closeAsk({ ...card, answer: "allow" }));
    return { run: card.runId, about: words.about };
  };
  const submit = async (run: string) => {
    const res = await handles.app.request("/internal/stick-tools/call", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${ENGINE_SECRET}` },
      body: JSON.stringify({ stick_id: bot.id, thread_id: await threadId(), run_id: run, someone_else: false, tool: "pulsar_submit", args: STEP }),
    });
    return { status: res.status, body: (await res.json()) as { error?: string } };
  };

  it("the invoice as it was shown is made final", async () => {
    const { run, about } = await asked();
    expect(about).toBe("Make sales invoice INV-0142 final: for Sipho Nkosi, R2,450.00");
    const r = await submit(run);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(written).toEqual([FINAL]);
  }, 60_000);

  it("another amount or another customer after the question: nothing is made final, and the Stick hears what changed", async () => {
    for (const [change, now] of [
      [{ grand_total: 24500 }, "for Sipho Nkosi, R24,500.00"],
      [{ customer_name: "Lerato Khumalo" }, "for Lerato Khumalo, R2,450.00"],
    ] as const) {
      invoice = INVOICE;
      const { run, about } = await asked();
      invoice = { ...INVOICE, ...change };
      const r = await submit(run);
      expect(r.status).toBe(409);
      expect(r.body.error).toContain(about);
      expect(r.body.error).toContain(now);
      expect(written).toEqual([]);
    }
  }, 60_000);

  it("after a new question with what it says now, it is made final", async () => {
    invoice = { ...INVOICE, grand_total: 24500 };
    const { run } = await asked();
    expect((await submit(run)).status).toBe(200);
    expect(written).toEqual([FINAL]);
  }, 60_000);
});
