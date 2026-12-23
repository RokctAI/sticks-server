import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sessionCookieHeader } from "../../../packages/testkit/src/index.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import type { AppHandles } from "../../api/src/app.js";
import { asSystem } from "../../../packages/db/src/database/row-security.ts";
import { startEngine } from "./engine.js";

// Two layers (README "Testing: two layers"): this file runs here against a Pulsar stand-in, and PlatformStack reruns it
// against real Pulsar. A new or changed step must pass both ways; update PlatformStack's platform test with it.
// End-to-end steps on one real engine over HTTP: what one step does is what the next step sees.
// Scripted model (no provider key); the Groq version is listed in docs/tasks/groq-e2e.md.
const ORIGIN = "http://127.0.0.1:5173";
// A fixture, not a credential. Kept apart from the header prefix so the header is built, not written out.
// Platform test (platformstack platform/tests): STICKS_E2E_PULSAR_SOCKET names a real Pulsar's engine socket and
// STICKS_E2E_ENGINE_SECRET its secret; the stand-in below is then not started and the same steps run against Pulsar.
const REAL_PULSAR_SOCKET = process.env.STICKS_E2E_PULSAR_SOCKET ?? "";
const REAL_PULSAR = REAL_PULSAR_SOCKET !== "";
const ENGINE_SECRET = REAL_PULSAR ? (process.env.STICKS_E2E_ENGINE_SECRET ?? "") : "engine-secret-for-tests-" + "0002";

// A stand-in for Pulsar on the real unix socket (STICKS_PULSAR_SOCKET), so the engine's own socketTransport, HTTP
// routes and session checks run end to end. Runs are let through (reserve/extend/settle ok); balance is "off"
// (service_unavailable), so the other steps see the state they saw before. Packs and top_up answer like core.
const PACK = { product_id: "credits_500", credits: 500, web_price_zar: "49.00" };
const pulsarCalls: Array<{ path: string; auth: string | undefined; body: Record<string, unknown> }> = [];
const toppedUp = new Set<string>();
function startPulsarStandIn(socketPath: string): Promise<Server> {
  const server = createServer((req, res) => {
    let text = "";
    req.on("data", (c: Buffer) => (text += c.toString("utf8")));
    req.on("end", () => {
      const body = (text ? JSON.parse(text) : {}) as Record<string, unknown>;
      const path = req.url ?? "";
      pulsarCalls.push({ path, auth: req.headers.authorization, body });
      const send = (answer: unknown) => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(answer));
      };
      if (req.headers.authorization !== `Bearer ${ENGINE_SECRET}`) return send({ ok: false, reason: "unauthorized" });
      switch (path) {
        case "/credits/reserve":
        case "/credits/extend":
          return send({ ok: true, block_micros: 500_000 });
        case "/credits/settle":
          return send({ ok: true });
        case "/credits/packs":
          return send({ ok: true, packs: [PACK, { product_id: "", credits: 10 }, { product_id: "credits_zero", credits: 0 }] });
        case "/credits/top_up": {
          if (body.product_id !== PACK.product_id) return send({ ok: false, reason: "unknown_pack" });
          const token = String(body.purchase_token);
          // Idempotent on the purchase token, like core's credits_topup.top_up: a repeat (the app retrying after a
          // dropped answer) gets the same ok answer and adds nothing.
          if (toppedUp.has(token)) return send({ ok: true, added_micros: PACK.credits * 10_000, balance_micros: 1_200 * 10_000 });
          toppedUp.add(token);
          return send({ ok: true, added_micros: PACK.credits * 10_000, balance_micros: 1_200 * 10_000 });
        }
        default:
          return send({ ok: false, reason: "service_unavailable" });
      }
    });
  });
  return new Promise((resolve) => server.listen(socketPath, () => resolve(server)));
}

describe("end-to-end steps on one engine (shared Postgres, scripted model)", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: AppHandles;
  let pulsar: Server;

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-e2e-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-e2e-data-"));
    await mkdir(join(dataDir, "home"), { recursive: true });
    const pulsarSocket = REAL_PULSAR ? REAL_PULSAR_SOCKET : join(secrets, "pulsar.sock");
    if (!REAL_PULSAR) pulsar = await startPulsarStandIn(pulsarSocket);
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString(), STICKS_PULSAR_SOCKET: pulsarSocket },
      secretsDir: secrets,
      overrides: {
        dataDir,
        sandboxProvider: "fake",
        agentRuntime: "scripted",
        signupsEnabled: "true",
        webOrigin: ORIGIN,
        authUrl: ORIGIN,
      },
    });
  }, 600_000);

  afterAll(async () => {
    await handles?.stop();
    await new Promise((resolve) => (pulsar ? pulsar.close(resolve) : resolve(undefined)));
    await pg?.stop();
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  const signUp = async (label: string) => {
    const signup = await handles.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ email: `${label}-${Date.now()}@sticks.test`, password: "test-password-123", name: "E2E tester" }),
    });
    expect(signup.status).toBeLessThan(400);
    const cookie = sessionCookieHeader(signup);
    const rpc = (procedure: string, json: unknown) =>
      handles.app.request(`/rpc/${procedure}`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie, origin: ORIGIN },
        body: JSON.stringify({ json }),
      });
    return { cookie, rpc };
  };

  const completedRuns = async (botId: string, count: number) => {
    const deadline = Date.now() + 120_000;
    let statuses: string[] = [];
    while (Date.now() < deadline) {
      const runs = await asSystem(handles.prisma).run.findMany({ where: { botId }, select: { status: true } });
      statuses = runs.map((run) => run.status);
      if (statuses.filter((s) => s === "completed").length >= count) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    return statuses;
  };

  it("credits over HTTP: signed-out is refused, a signed-in owner sees ok, Continue clears nothing, renewal needs the engine secret", async () => {
    // Real Pulsar has the wallet on, so the strip also shows the balance (credits); the stand-in has it off.
    const creditsOk = REAL_PULSAR ? { state: "ok", balance: expect.any(Number), owner: true } : { state: "ok", owner: true };
    const refused = await handles.app.request("/internal/credits");
    expect(refused.status).toBe(401);

    const { cookie } = await signUp("credits");
    const read = await handles.app.request("/internal/credits", { headers: { cookie, origin: ORIGIN } });
    expect(read.status).toBe(200);
    expect(await read.json()).toEqual(creditsOk);

    // Nothing ran out, so Continue has nothing to clear (acknowledgeCreditsBack is false unless state is "back").
    const ack = await handles.app.request("/internal/credits/ack", { method: "POST", headers: { cookie, origin: ORIGIN } });
    expect(ack.status).toBe(200);
    expect(await ack.json()).toEqual({ cleared: false });

    const noSecret = await handles.app.request("/internal/credits/renewed", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scope: "cycle" }),
    });
    expect(noSecret.status).toBe(401);
    const wrongSecret = await handles.app.request("/internal/credits/renewed", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer not-the-secret" },
      body: JSON.stringify({ scope: "cycle" }),
    });
    expect(wrongSecret.status).toBe(401);

    // A renewal with nobody stopped wakes nobody, and the owner still sees ok afterwards (the step before is not undone).
    const renewed = await handles.app.request("/internal/credits/renewed", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${ENGINE_SECRET}` },
      body: JSON.stringify({ scope: "all" }),
    });
    expect(renewed.status).toBe(200);
    expect(((await renewed.json()) as { woken: string[] }).woken).toEqual([]);
    const after = await handles.app.request("/internal/credits", { headers: { cookie, origin: ORIGIN } });
    expect(await after.json()).toEqual(creditsOk);
  }, 300_000);

  // Google Play cannot be reached from CI, so against real Pulsar the next test buys the same pack on the web (PayFast
  // through the hub) instead; this one runs on the stand-in only.
  it.skipIf(REAL_PULSAR)("top-up over HTTP: packs and top_up need a session, go to Pulsar over the socket with the engine secret, and a token is used once", async () => {
    const packsOut = await handles.app.request("/internal/credits/packs");
    expect(packsOut.status).toBe(401);
    const topUpOut = await handles.app.request("/internal/credits/top_up", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ product_id: PACK.product_id, purchase_token: "gp:signed-out" }),
    });
    expect(topUpOut.status).toBe(401);
    expect(pulsarCalls.filter((c) => c.path === "/credits/packs" || c.path === "/credits/top_up")).toEqual([]);

    const { cookie } = await signUp("topup");
    const packs = await handles.app.request("/internal/credits/packs", { headers: { cookie, origin: ORIGIN } });
    expect(packs.status).toBe(200);
    // Packs without a product id or with no credits are dropped.
    expect(await packs.json()).toEqual({ packs: [PACK] });

    const post = (json: unknown) =>
      handles.app.request("/internal/credits/top_up", {
        method: "POST",
        headers: { "content-type": "application/json", cookie, origin: ORIGIN },
        body: JSON.stringify(json),
      });
    const missing = await post({ product_id: PACK.product_id });
    expect(missing.status).toBe(400);

    const bought = await post({ product_id: PACK.product_id, purchase_token: "gp:token-1" });
    expect(bought.status).toBe(200);
    expect(await bought.json()).toEqual({ ok: true, added: 500, balance: 1_200 });
    const call = pulsarCalls.find((c) => c.path === "/credits/top_up");
    expect(call?.auth).toBe(`Bearer ${ENGINE_SECRET}`);
    expect(call?.body).toMatchObject({ product_id: PACK.product_id, purchase_token: "gp:token-1" });
    expect(typeof call?.body.user).toBe("string");
    expect(call?.body.user).not.toBe("");

    const again = await post({ product_id: PACK.product_id, purchase_token: "gp:token-1" });
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ ok: true, added: 500, balance: 1_200 });
    expect(pulsarCalls.filter((c) => c.path === "/credits/top_up")).toHaveLength(2);
    const unknown = await post({ product_id: "nope", purchase_token: "gp:token-2" });
    expect(unknown.status).toBe(402);
    expect(await unknown.json()).toEqual({ ok: false, reason: "unknown_pack" });

    // Balance is off on the stand-in, so the strip keeps its old state.
    const read = await handles.app.request("/internal/credits", { headers: { cookie, origin: ORIGIN } });
    expect(await read.json()).toEqual({ state: "ok", owner: true });
  }, 300_000);

  // Platform test only: real Pulsar and the real hub (PlatformStack platform/tests). The hub sells PACK on the web; the
  // checkout makes a PayFast order, STICKS_E2E_MARK_PAID <order> marks it paid as PayFast's notice would, and top_up
  // claims it. CI cannot reach PayFast, so that one step is the platform test's.
  it.runIf(REAL_PULSAR)("web top-up over HTTP against real Pulsar and the hub: packs, checkout, paid order claimed once", async () => {
    const { cookie } = await signUp("webtopup");
    const headers = { "content-type": "application/json", cookie, origin: ORIGIN };
    const packs = await handles.app.request("/internal/credits/packs", { headers: { cookie, origin: ORIGIN } });
    expect(packs.status).toBe(200);
    expect(await packs.json()).toEqual({ packs: [PACK] });

    const checkout = await handles.app.request("/internal/credits/checkout", {
      method: "POST",
      headers,
      body: JSON.stringify({ product_id: PACK.product_id }),
    });
    expect(checkout.status).toBe(200);
    const order = ((await checkout.json()) as { order: string }).order;
    expect(order).toMatch(/^pf:/);

    const post = (json: unknown) =>
      handles.app.request("/internal/credits/top_up", { method: "POST", headers, body: JSON.stringify(json) });
    const unpaid = await post({ product_id: PACK.product_id, purchase_token: order });
    expect(unpaid.status).toBe(402);

    execFileSync("sh", ["-c", `${process.env.STICKS_E2E_MARK_PAID ?? "false"} "$1"`, "sh", order.slice(3)], { stdio: "ignore" });
    const before = ((await (await handles.app.request("/internal/credits", { headers: { cookie, origin: ORIGIN } })).json()) as { balance: number }).balance;
    const bought = await post({ product_id: PACK.product_id, purchase_token: order });
    expect(bought.status).toBe(200);
    const got = (await bought.json()) as { ok: boolean; added: number; balance: number };
    expect(got).toMatchObject({ ok: true, added: PACK.credits });
    expect(got.balance).toBe(before + PACK.credits);

    // The same order again (the app retrying) gets the same ok answer and adds nothing.
    const again = await post({ product_id: PACK.product_id, purchase_token: order });
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ ok: true, added: PACK.credits, balance: got.balance });
    const after = ((await (await handles.app.request("/internal/credits", { headers: { cookie, origin: ORIGIN } })).json()) as { balance: number }).balance;
    expect(after).toBe(got.balance);
  }, 300_000);

  it("a chat keeps what was said: two messages to one Stick are both stored, in order, after two completed runs", async () => {
    const { rpc } = await signUp("chat");
    const created = await rpc("bots/create", { name: "Steps test" });
    expect(created.status).toBe(200);
    const botId = ((await created.json()) as { json: { id: string } }).json.id;

    const first = "My favourite colour is green";
    expect((await rpc("threads/send", { botId, text: first })).status).toBeLessThan(400);
    expect(await completedRuns(botId, 1)).toContain("completed");

    const second = "What did I just tell you?";
    expect((await rpc("threads/send", { botId, text: second })).status).toBeLessThan(400);
    const statuses = await completedRuns(botId, 2);
    expect(statuses.filter((s) => s === "completed").length).toBeGreaterThanOrEqual(2);

    // What step one wrote is what step two stands on: both user messages are stored, first before second.
    const threads = await asSystem(handles.prisma).thread.findMany({ where: { botId }, select: { id: true } });
    expect(threads.length).toBeGreaterThan(0);
    const messages = await asSystem(handles.prisma).message.findMany({
      where: { threadId: { in: threads.map((t) => t.id) } },
      orderBy: { createdAt: "asc" },
      select: { role: true, blocks: true },
    });
    const text = (blocks: unknown) => JSON.stringify(blocks);
    const at = (needle: string) => messages.findIndex((m) => m.role === "user" && text(m.blocks).includes(needle));
    expect(at(first)).toBeGreaterThanOrEqual(0);
    expect(at(second)).toBeGreaterThan(at(first));
    // The Stick answered each message (a bot message after each user message).
    expect(messages.slice(at(first) + 1).some((m) => m.role === "bot")).toBe(true);
    expect(messages.slice(at(second) + 1).some((m) => m.role === "bot")).toBe(true);

    // Patch 0008 (turn time on every reply): each Stick reply carries a steps block with the turn's duration,
    // even a turn that used no tools. Upstream's completedRunBlocks adds it when a run is finalized.
    const replies = messages.filter((m) => m.role === "bot");
    expect(replies.length).toBeGreaterThanOrEqual(2);
    for (const reply of replies) {
      const blocks = (Array.isArray(reply.blocks) ? reply.blocks : []) as Array<{ kind?: string; durationMs?: unknown }>;
      const steps = blocks.filter((b) => b.kind === "steps");
      expect(steps.length).toBeGreaterThan(0);
      expect(typeof steps[steps.length - 1]?.durationMs).toBe("number");
    }
  }, 600_000);
});
