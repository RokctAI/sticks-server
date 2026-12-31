import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sessionCookieHeader } from "../../../packages/testkit/src/index.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { asSystem, runAsSystem } from "../../../packages/db/src/database/row-security.ts";
import { askAnswerHooks, answerRunInput } from "../../../packages/db/src/threads/thread-ask.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { businessChiefs } from "./business-chiefs.js";
import { type EngineHandles, startEngine } from "./engine.js";
import { answerProjectOffer, type ProjectOfferDeps, raiseProjectOffers } from "./project-offers.js";
import { ownerName } from "./record-access.js";
import { tenderAskStore } from "./tender-ask-store.js";

// Agent queue item 822, the part the unit tests could not check: on a real Postgres, with the engine's own tables and
// chats, the offer stands in the chief's chat as the app reads it, only its owner's tap counts, and the Stick starts no
// work by it. Pulsar is a stand-in that keeps one project.
const ORIGIN = "http://127.0.0.1:5173";

describe("offers to clear an old project on a real database (queue item 822)", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  let cookie = "";
  let stick = { id: "", spaceId: "", userId: "", threadId: "" };
  let projects: Array<Record<string, unknown>> = [];
  const cleared: Array<Record<string, unknown>> = [];

  const deps = (): ProjectOfferDeps => {
    const store = tenderAskStore({ prisma: handles.prisma, realtime: { publish: async () => {} } as never, enqueue: async () => {} });
    const sys = <R>(fn: () => Promise<R>) => runAsSystem("test", fn);
    return {
      query: handles.sql,
      chiefs: () => businessChiefs(handles.sql),
      pulsar: async (_org, path, body) => {
        if (path === "/projects/due") return { ok: true, projects };
        cleared.push(body);
        projects = projects.filter((p) => p.name !== body.name);
        return { ok: true };
      },
      bidSent: async () => {},
      bidResult: async () => {},
      ownerName: (org, userId) => ownerName(handles.sql, org, userId),
      postCard: (lead, blocks, task) => sys(() => store.postBlocks(lead, blocks, task)),
      postNote: (lead, words) => sys(() => store.postNote(lead, words)),
      closeAsk: (a) => sys(() => store.closeAsk(a)),
      withdrawAsk: (a) => sys(() => store.withdrawAsk(a)),
    };
  };
  /** The chat's questions, as the app reads them. */
  const asks = async () => {
    const res = await handles.app.request("/rpc/threads/get", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, origin: ORIGIN },
      body: JSON.stringify({ json: { botId: stick.id } }),
    });
    const said = JSON.stringify(await res.json());
    expect(res.status, said).toBe(200);
    const found: Array<Record<string, unknown>> = [];
    const walk = (v: unknown) => {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === "object") {
        if ((v as { kind?: unknown }).kind === "ask") found.push(v as Record<string, unknown>);
        Object.values(v).forEach(walk);
      }
    };
    walk(JSON.parse(said));
    return found;
  };
  const row = async () => ((await handles.sql(`SELECT * FROM sticks_project_offers`, [])) as Array<{ run_id: string; message_id: string; answer: string | null; again_on: string | null }>)[0]!;

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-offers-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), "engine-secret-for-tests-" + "0822"); // a fixture, not a credential
    dataDir = await mkdtemp(join(tmpdir(), "sticks-offers-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString() },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN },
    });
    prisma = asSystem(handles.prisma);
    const signup = await handles.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ email: `offers-${Date.now()}@sticks.test`, password: "test-password-123", name: "Offers tester" }),
    });
    expect(signup.status).toBeLessThan(400);
    cookie = sessionCookieHeader(signup);
    const made = await handles.app.request("/rpc/bots/create", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, origin: ORIGIN },
      body: JSON.stringify({ json: { name: "Mandy", title: "Chief of staff", description: "Chief of staff", instructions: "" } }),
    });
    const id = ((await made.json()) as { json: { id: string } }).json.id;
    const thread = await prisma.thread.findFirstOrThrow({ where: { botId: id }, orderBy: { createdAt: "asc" } });
    stick = { id, spaceId: thread.spaceId, userId: thread.userId, threadId: thread.id };
    projects = [{
      name: "PROJ-1", title: "School desks", company: "Acme", due: "2026-12-18", from: "tender", slug: "desks", bid: null,
      tasks: 8, tasks_done: 2, tasks_total: 8, files: 2, in_books: 0,
    }];
  }, 600_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  const press = async (answer: string, by = stick.userId, today = "2026-12-23") => {
    const mine = (input: Parameters<typeof answerProjectOffer>[1]) => answerProjectOffer(deps(), input, today);
    askAnswerHooks.unshift(mine); // before the engine's own, whose Pulsar isn't there
    try {
      const { run_id, message_id } = await row();
      return await answerRunInput(handles.prisma, { spaceId: stick.spaceId, threadId: stick.threadId, runId: run_id, messageId: message_id, answeredByUserId: by, answer });
    } finally {
      askAnswerHooks.splice(askAnswerHooks.indexOf(mine), 1);
    }
  };

  it("the question stands in the chief's chat with its choices, none of them recommended", async () => {
    expect(await raiseProjectOffers(deps(), { day: "2026-12-23", hour: 9 })).toBe(1);
    const [ask, ...more] = await asks();
    expect(more).toEqual([]);
    expect(ask).toMatchObject({ status: "pending", recommend: false });
    expect(String(ask!.text).split("\n")[0]).toBe("Should I delete this project?");
    expect((ask!.actions as Array<{ id: string }>).map((a) => a.id)).toEqual(["delete", "sent", "later", "keep"]);
    expect(await raiseProjectOffers(deps(), { day: "2026-12-24", hour: 9 })).toBe(0);
  });

  it("put off, it comes again a week later; then the owner's yes clears the project and starts no work", async () => {
    await press("later");
    expect(await row()).toMatchObject({ answer: "later", again_on: "2026-12-30" });
    expect((await asks())[0]).toMatchObject({ status: "answered", answer: "later" });
    expect(await raiseProjectOffers(deps(), { day: "2026-12-30", hour: 9 })).toBe(1);

    await press("delete", "somebody-else", "2026-12-30");
    expect(cleared).toEqual([]);
    await press("delete", stick.userId, "2026-12-30");
    expect(cleared).toEqual([{ name: "PROJ-1", action: "delete", approved_by: await ownerName(handles.sql, (await businessChiefs(handles.sql))[0]!.org, stick.userId) }]);
    expect(cleared[0]!.approved_by).toBeTruthy();
    expect((await asks()).map((a) => a.status)).toEqual(["answered", "answered"]);
    expect(await prisma.run.count({ where: { botId: stick.id, status: { not: "completed" } } })).toBe(0);
    expect(await raiseProjectOffers(deps(), { day: "2027-01-30", hour: 9 })).toBe(0);
  });

  it("a card whose project was cleared by hand leaves the chat", async () => {
    projects = [{ name: "PROJ-2", title: "Office fit-out", company: "Acme", due: "2026-12-01", from: null, tasks: 0, tasks_done: 0, tasks_total: 0, files: 0, in_books: 0 }];
    expect(await raiseProjectOffers(deps(), { day: "2027-02-01", hour: 9 })).toBe(1);
    expect((await asks()).filter((a) => a.status === "pending")).toHaveLength(1);
    projects = [];
    await raiseProjectOffers(deps(), { day: "2027-02-01", hour: 10 });
    expect((await asks()).filter((a) => a.status === "pending")).toHaveLength(0);
  });
});
