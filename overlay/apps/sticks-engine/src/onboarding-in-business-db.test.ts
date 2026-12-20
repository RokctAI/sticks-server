import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { asSystem, runAsSystem } from "../../../packages/db/src/database/row-security.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { type EngineHandles, startEngine } from "./engine.js";
import { CHIEF_OF_STAFF_SPAWN_KEY, endOnboardingSession, ONBOARDING_SUMMARY_PATH, openOnboardingSession, prismaChatReader, startOnboardingSession } from "./onboarding-sessions.js";
import { registerTenant } from "./tenants.js";

// Queue item 108 (Ray 2026-12-20: on the one site "they can just be in their space"): on a real Postgres, the hub
// names the business at the onboarding sign-in, so the onboarding Stick starts inside the space the business already
// registered, and at finish it stays there as the chief of staff with a summary of the chat in its own memory.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const ENGINE_SECRET = "engine-secret-for-tests-" + "0108";
const AUTH_SECRET = "auth-secret-for-tests-" + "0108-0108-0108";
const PUBLIC_KEY = "A".repeat(43) + "=";

describe("onboarding inside the business's own space, on a real database (queue item 108)", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-onboarding-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-onboarding-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString() },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN },
    });
    prisma = asSystem(handles.prisma);
  }, 600_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  it("starts the Stick in the business's space and keeps it there as the chief of staff with the chat's summary", async () => {
    const business = await registerTenant(handles.sql, { tenant: "acme", site: "acme.usesticks.com", company: "Acme", publicKey: PUBLIC_KEY });
    const other = await registerTenant(handles.sql, { tenant: "globex", site: "globex.usesticks.com", company: "Globex", publicKey: PUBLIC_KEY });
    const space = (await handles.sql(`SELECT id FROM spaces WHERE "organizationId" = $1`, [business.orgId])) as Array<{ id: string }>;

    const named = { tenant: "acme", site: "acme.usesticks.com", company: "Acme", aiEnabled: true };
    const started = await startOnboardingSession(handles.sql, "onboarding-token-acme", AUTH_SECRET, new Date(), named);
    expect(started.bearer).toBeTruthy();
    const stick = await prisma.bot.findUniqueOrThrow({ where: { id: started.stickId } });
    expect(stick.spaceId).toBe(space[0]!.id);
    // Coming back the next day finds the same Stick in the same space.
    const again = await startOnboardingSession(handles.sql, "onboarding-token-acme", AUTH_SECRET, new Date(), named);
    expect(again.stickId).toBe(started.stickId);

    // The onboarding chat, written the way the app writes it (the content is encrypted at rest).
    const thread = await prisma.thread.findFirstOrThrow({ where: { botId: started.stickId } });
    await prisma.message.create({ data: { threadId: thread.id, seq: 1, role: "user", blocks: [{ kind: "text", text: "We sell running shoes in Durban." }] } });
    await prisma.message.create({ data: { threadId: thread.id, seq: 2, role: "bot", botId: started.stickId, blocks: [{ kind: "text", text: "Who buys most?" }] } });

    const prompts: string[] = [];
    const key = await openOnboardingSession(handles.sql, "onboarding-token-acme");
    // The same reader the engine uses: the chat's words are encrypted at rest, so plain SQL would read none.
    const readChat = prismaChatReader(handles.prisma, (fn) => runAsSystem("onboarding test", fn));
    await endOnboardingSession(handles.sql, key, {
      summarise: async (prompt) => {
        prompts.push(prompt);
        return "- sells running shoes in Durban";
      },
      readChat,
    });

    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("user: We sell running shoes in Durban.");
    expect(prompts[0]).toContain("bot: Who buys most?");
    const kept = await prisma.bot.findUniqueOrThrow({ where: { id: started.stickId } });
    expect(kept.spaceId).toBe(space[0]!.id);
    expect(kept.spawnKey).toBe(`${CHIEF_OF_STAFF_SPAWN_KEY}:${started.stickId}`);
    expect(kept.archivedAt).toBeNull();
    const memory = (await handles.sql(`SELECT content FROM memory_documents WHERE "botId" = $1 AND path = $2`, [started.stickId, ONBOARDING_SUMMARY_PATH])) as Array<{
      content: string;
    }>;
    expect(memory[0]?.content).toBe("- sells running shoes in Durban");
    // The business, its space and its chat stay; nothing reached the other business.
    expect(await prisma.organization.findUnique({ where: { id: business.orgId } })).not.toBeNull();
    expect(await prisma.message.count({ where: { threadId: thread.id } })).toBe(2);
    expect(await prisma.bot.count({ where: { space: { organizationId: other.orgId } } })).toBe(0);
  });
});
