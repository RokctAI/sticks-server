import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sticksRunNotes } from "../../../packages/adapters/src/runs/turn/run-model-turn.ts";
import { asSystem } from "../../../packages/db/src/database/row-security.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { askAnswerHooks } from "../../../packages/db/src/threads/thread-ask.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { type EngineHandles, startEngine } from "./engine.js";
import { ensureHubTeamSpace, ensureSeniorChiefOfStaff } from "./hub-team.js";
import { keepAsChiefOfStaff, startOnboardingSession } from "./onboarding-sessions.js";
import { setTenantPulsar } from "./pulsar-link.js";
import { openPulsarSession } from "./pulsar-session.js";
import { stickUserName } from "./pulsar-signing.js";
import { notePlatformCaller } from "./platform-callers.js";
import { COUPON_NOTE } from "./coupon-card.js";
import { saveStickToken } from "./stick-pulsar-accounts.js";
import { engineUserId, registerTenant, type Tenant } from "./tenants.js";

// The coupon form (coupon-card.ts) on a real Postgres with the engine's own tables: only a platform administrator, only in a chat
// with Sticks Platforms' senior chief of staff, and only after their own words named a coupon. All people are made up.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const ENGINE_SECRET = "engine-secret-for-tests-" + "coupon";
const AUTH_SECRET = "auth-secret-for-tests-" + "coupon-coupon-coupon";
const ADMIN = "Administrator";
const STAFF = "naledi@platforms.test";

describe("who a Stick fills the coupon form in for", () => {
  let pg: DisposablePostgres, handles: EngineHandles, prisma: PrismaClient, pulsar: Server;
  let secrets = "", dataDir = "";
  const at: Record<string, { tenant: Tenant; stick: string; thread: string; space: string }> = {};

  beforeAll(async () => {
    pulsar = createServer((req, res) => {
      req.resume();
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ message: {} }));
    });
    await new Promise<void>((done) => pulsar.listen(0, "127.0.0.1", done));
    const pulsarUrl = `http://127.0.0.1:${(pulsar.address() as AddressInfo).port}`;
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-coupon-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-coupon-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString(), STICKS_ENGINE_URL: "https://engine.example.com", STICKS_PULSAR_URL: pulsarUrl },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN, authSecret: AUTH_SECRET },
    });
    prisma = asSystem(handles.prisma);
    for (const [name, people] of [["sticks-platforms", [ADMIN, STAFF]], ["bakery", [ADMIN]]] as const) {
      const site = `${name}.usesticks.com`;
      const { stickId } = await startOnboardingSession(handles.sql, `onboarding-token-${name}`, AUTH_SECRET, new Date(), { tenant: name, site, company: name, aiEnabled: true });
      const tenant = await registerTenant(handles.sql, { tenant: name, site, company: name, publicKey: Buffer.alloc(32, 7).toString("base64") });
      await setTenantPulsar(handles.sql, name, pulsarUrl);
      await saveStickToken(handles.sql, stickId, stickUserName(stickId), `stk_${stickId}`, ENGINE_SECRET);
      await keepAsChiefOfStaff(handles.sql, stickId, true);
      for (const user of people) {
        const id = engineUserId(tenant, user);
        await openPulsarSession(handles.sql, { user, role: "owner", tenant: name, guest: false }, AUTH_SECRET, new Date(), {
          orgId: tenant.orgId, spaceId: tenant.spaceId, userId: id, userPrefix: tenant.userPrefix, platform: tenant.platform,
        });
        if (user === ADMIN) await notePlatformCaller(handles.sql, id, "platform.usesticks.com");
      }
      at[name] = { tenant, stick: stickId, thread: (await prisma.bot.findUniqueOrThrow({ where: { id: stickId }, include: { thread: true } })).thread!.id, space: tenant.spaceId };
    }
    const { tenant } = at["sticks-platforms"]!;
    const space = await ensureHubTeamSpace(handles.sql, tenant.orgId, engineUserId(tenant, ADMIN));
    const { id } = await ensureSeniorChiefOfStaff(handles.sql, space, engineUserId(tenant, ADMIN));
    at.senior = { tenant, stick: id, space, thread: (await prisma.bot.findUniqueOrThrow({ where: { id }, include: { thread: true } })).thread!.id };
  }, 600_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await new Promise((done) => pulsar.close(done));
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
    askAnswerHooks.length = 0;
    sticksRunNotes.length = 0;
  });

  const says = async (where: string, who: string | undefined, text: string) => {
    const { tenant, thread } = at[where]!;
    const seq = await prisma.message.count({ where: { threadId: thread } });
    await prisma.message.create({ data: { threadId: thread, seq: seq + 1000, role: "user", blocks: [{ kind: "text", text }] as never, ...(who ? { authorUserId: engineUserId(tenant, who) } : {}) } });
  };
  const told = async (where: string, who: string, trigger = "user") => {
    const { tenant, stick, thread, space } = at[where]!;
    const ids = { spaceId: space, botId: stick, threadId: thread, userId: engineUserId(tenant, who), status: "completed" };
    const task = await prisma.task.create({ data: { ...ids, prompt: "test" } });
    const run = await prisma.run.create({ data: { ...ids, trigger, taskId: task.id } });
    const r = { runId: run.id, botId: stick, threadId: thread, spaceId: space, userId: ids.userId, trigger, prompt: "test", model: { provider: "scripted", id: "scripted" } };
    return (await Promise.all(sticksRunNotes.map((note) => note(r).catch(() => undefined)))).includes(COUPON_NOTE);
  };

  it("only the platform's administrator, with the senior chief of staff, after their own word", async () => {
    expect(at.senior!.tenant.platform).toBe(true);
    expect(await told("senior", ADMIN)).toBe(false); // nobody named a coupon
    await says("senior", undefined, "Make me a coupon for a year"); // no person wrote that
    await says("senior", STAFF, "Make me a coupon for a year"); // somebody who works there
    expect(await told("senior", ADMIN)).toBe(false);
    expect(await told("senior", STAFF)).toBe(false);
    await says("senior", ADMIN, "Make a coupon for Mandla, free until 18 January");
    expect(await told("senior", ADMIN)).toBe(true);
    expect(await told("senior", ADMIN, "routine")).toBe(false);
    expect(await told("senior", STAFF)).toBe(false);
    // Another Stick of Sticks Platforms, its chief of staff too, and a Stick of another business of theirs: nothing of coupons.
    for (const where of ["sticks-platforms", "bakery"]) {
      await says(where, ADMIN, "Make a coupon for Mandla");
      expect(await told(where, ADMIN)).toBe(false);
    }
  });
});
