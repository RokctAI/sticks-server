import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sessionCookieHeader } from "../../../packages/testkit/src/index.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import type { AppHandles } from "../../api/src/app.js";
import { startEngine } from "./engine.js";

// End-to-end steps on one real engine over HTTP: what one step does is what the next step sees.
// Scripted model (no provider key); the Groq version is listed in docs/tasks/groq-e2e.md.
const ORIGIN = "http://127.0.0.1:5173";
// A fixture, not a credential. Kept apart from the header prefix so the header is built, not written out.
const ENGINE_SECRET = "engine-secret-for-tests-" + "0002";

describe("end-to-end steps on one engine (shared Postgres, scripted model)", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: AppHandles;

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
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString() },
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
      const runs = await handles.prisma.run.findMany({ where: { botId }, select: { status: true } });
      statuses = runs.map((run) => run.status);
      if (statuses.filter((s) => s === "completed").length >= count) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    return statuses;
  };

  it("credits over HTTP: signed-out is refused, a signed-in owner sees ok, Continue clears nothing, renewal needs the engine secret", async () => {
    const refused = await handles.app.request("/internal/credits");
    expect(refused.status).toBe(401);

    const { cookie } = await signUp("credits");
    const read = await handles.app.request("/internal/credits", { headers: { cookie, origin: ORIGIN } });
    expect(read.status).toBe(200);
    expect(await read.json()).toEqual({ state: "ok" });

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
    expect(await after.json()).toEqual({ state: "ok" });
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
    const threads = await handles.prisma.thread.findMany({ where: { botId }, select: { id: true } });
    expect(threads.length).toBeGreaterThan(0);
    const messages = await handles.prisma.message.findMany({
      where: { threadId: { in: threads.map((t) => t.id) } },
      orderBy: { createdAt: "asc" },
      select: { role: true, blocks: true },
    });
    const text = (blocks: unknown) => JSON.stringify(blocks);
    const at = (needle: string) => messages.findIndex((m) => m.role === "user" && text(m.blocks).includes(needle));
    expect(at(first)).toBeGreaterThanOrEqual(0);
    expect(at(second)).toBeGreaterThan(at(first));
    // The Stick answered each message (an assistant message after each user message).
    expect(messages.slice(at(first) + 1).some((m) => m.role === "assistant")).toBe(true);
    expect(messages.slice(at(second) + 1).some((m) => m.role === "assistant")).toBe(true);

    // Patch 0008 (turn time on every reply): each Stick reply carries a steps block with the turn's duration,
    // even a turn that used no tools. Upstream's completedRunBlocks adds it when a run is finalized.
    const replies = messages.filter((m) => m.role === "assistant");
    expect(replies.length).toBeGreaterThanOrEqual(2);
    for (const reply of replies) {
      const blocks = (Array.isArray(reply.blocks) ? reply.blocks : []) as Array<{ kind?: string; durationMs?: unknown }>;
      const steps = blocks.filter((b) => b.kind === "steps");
      expect(steps.length).toBeGreaterThan(0);
      expect(typeof steps[steps.length - 1]?.durationMs).toBe("number");
    }
  }, 600_000);
});
