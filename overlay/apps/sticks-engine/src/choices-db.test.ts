import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { privateKeyFromRawBase64, signEnvelope } from "@rokct/hub-token";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { asSystem } from "../../../packages/db/src/database/row-security.ts";
import { sticksWholeQuestion } from "../../../packages/adapters/src/runs/turn/run-turn-pause.ts";
import { type EngineHandles, startEngine } from "./engine.js";
import { pulsarFront, SIGN_IN_PATH } from "./pulsar-front.js";
import type { NodeEnv } from "./serve.js";
import { registerTenant } from "./tenants.js";

// Agent queue item 749, on a real Postgres: the answer the Sticks app sends for a Stick's list of choices reaches the Stick.
// Built by Claude Duet, 2026-12-23.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const ENGINE_SECRET = "engine-secret-for-tests-" + "0749";
const AUTH_SECRET = "auth-secret-for-tests-" + "0749-0749-0749";
const pair = generateKeyPairSync("ed25519");
const privateRaw = (pair.privateKey.export({ format: "der", type: "pkcs8" }) as Buffer).subarray(-32).toString("base64");
const publicRaw = (pair.publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("base64");

describe("a list of choices (agent queue item 749)", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  let nonce = 0;

  /** Signs in with the token Pulsar signs, and gives back the bearer the Sticks app then sends. */
  const signIn = async (tenant: string, site: string, user: string, role: string) => {
    const now = Math.floor(Date.now() / 1000);
    const envelope = signEnvelope({ tenant, user, role, exp: now + 300 }, {
      privateKey: privateKeyFromRawBase64(privateRaw), sender: { kind: "site", id: site }, nowSeconds: now, nonce: `c${(nonce += 1)}`,
    });
    const front = pulsarFront(handles.app, { query: handles.sql, authSecret: AUTH_SECRET, publicKey: () => undefined, sender: { kind: "site", id: "" }, tenant: "", env: {} });
    const authorization = `Bearer ${Buffer.from(JSON.stringify(envelope)).toString("base64url")}`;
    const res = await front.fetch(new Request(`http://engine${SIGN_IN_PATH}`, { method: "POST", headers: { authorization } }), {} as NodeEnv);
    expect(res.status).toBe(200);
    return ((await res.json()) as { token: string }).token;
  };
  const org = async (tenant: string) =>
    ((await handles.sql(`SELECT org_id, space_id FROM sticks_tenants WHERE tenant = $1`, [tenant])) as Array<{ org_id: string; space_id: string }>)[0]!;
  const stick = (spaceId: string, userId: string, name: string, description: string) =>
    prisma.bot.create({ data: { spaceId, userId, name, description, instructions: "", color: "#3E63DD" } as never });
  /** The Stick waits in `threadId` with a list of choices, as ask_user leaves it. */
  const asks = async (bot: { id: string; spaceId: string }, userId: string, threadId: string) => {
    const task = await prisma.task.create({ data: { spaceId: bot.spaceId, userId, botId: bot.id, threadId, prompt: "A job.", status: "waiting_input" } });
    const run = await prisma.run.create({ data: { spaceId: bot.spaceId, userId, botId: bot.id, threadId, taskId: task.id, status: "waiting_input", trigger: "user" } });
    const seq = await prisma.message.count({ where: { threadId } });
    const actions = [{ id: "choice-1", label: "Send it today" }, { id: "choice-2", label: "Wait until Monday" }];
    const blocks = [{ kind: "ask", text: sticksWholeQuestion("What about this quote?", "Quote 0042: 12 water tanks."), status: "pending", actions }];
    const message = await prisma.message.create({ data: { threadId, runId: run.id, botId: bot.id, seq: seq + 1, role: "bot", blocks: blocks as never } });
    return { runId: run.id, messageId: message.id };
  };

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-choices-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-choices-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString() },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN, authSecret: AUTH_SECRET },
    });
    prisma = asSystem(handles.prisma);
  }, 600_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  it("takes the pick the Sticks app sends, or the person's own words, in a Stick's chat and in a team chat", async () => {
    await registerTenant(handles.sql, { tenant: "acme", site: "acme.usesticks.com", company: "Acme", publicKey: publicRaw });
    const bearer = await signIn("acme", "acme.usesticks.com", "owner@example.com", "Sticks Owner");
    const acme = await org("acme");
    const owner = "acme/owner@example.com";
    const rpc = async (procedure: string, input: unknown) => {
      const res = await handles.app.request(`/rpc/${procedure}`, {
        method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` }, body: JSON.stringify({ json: input }),
      });
      return { status: res.status, body: ((await res.json()) as { json: Record<string, unknown> }).json };
    };
    const [thandi, sipho] = [await stick(acme.space_id, owner, "Thandi", "Sales"), await stick(acme.space_id, owner, "Sipho", "Stock")];
    const own = await prisma.thread.create({ data: { spaceId: thandi.spaceId, botId: thandi.id, userId: owner } });
    await prisma.thread.create({ data: { spaceId: sipho.spaceId, botId: sipho.id, userId: owner } });
    const team = await rpc("groups/create", { name: "Month end", botIds: [thandi.id, sipho.id] });
    expect(team.status).toBe(200);
    const groupId = String(team.body.id);
    const teamThread = await prisma.thread.findFirstOrThrow({ where: { groupId } });

    for (const [chat, threadId, answer, kept] of [
      [{ botId: thandi.id }, own.id, "choice-2", "choice-2"],
      [{ botId: thandi.id }, own.id, "Ask Mr Naidoo first", "Ask Mr Naidoo first"],
      [{ groupId }, teamThread.id, "choice-1", "choice-1"],
      [{ groupId }, teamThread.id, "Ask Mr Naidoo first", "Ask Mr Naidoo first"],
    ] as const) {
      const ask = await asks(thandi, owner, threadId);
      // What the app reads a team chat's card from: the message, and the run that still waits.
      const seen = (await rpc("threads/get", chat)).body as { messages: { id: string; botId?: string; blocks: { text?: string }[] }[]; activeRuns: { id: string; status: string }[] };
      expect(seen.activeRuns.find((r) => r.id === ask.runId)?.status).toBe("waiting_input");
      const message = seen.messages.find((m) => m.id === ask.messageId);
      expect(message?.blocks[0]?.text).toBe("What about this quote?\n\nQuote 0042: 12 water tanks.");
      if ("groupId" in chat) expect(message?.botId).toBe(thandi.id);
      expect((await rpc("threads/answer", { ...chat, ...ask, answer })).status).toBe(200);
      const block = ((await prisma.message.findUniqueOrThrow({ where: { id: ask.messageId } })).blocks as { status: string; answer: string }[])[0]!;
      expect(block).toMatchObject({ status: "answered", answer: kept });
      expect((await prisma.run.findUniqueOrThrow({ where: { id: ask.runId } })).status).not.toBe("waiting_input");
    }
  }, 120_000);

  it("puts what the choices are about into the question", () => {
    expect(sticksWholeQuestion("Which one?", "\nThe first is cheaper.\n")).toBe("Which one?\n\nThe first is cheaper.");
    expect(sticksWholeQuestion("Which one?", undefined)).toBe("Which one?");
  });
});
