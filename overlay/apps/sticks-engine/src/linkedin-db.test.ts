import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sticksAskWords } from "../../../packages/adapters/src/approvals/approval-ask.ts";
import { asSystem } from "../../../packages/db/src/database/row-security.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { askAnswerHooks } from "../../../packages/db/src/threads/thread-ask.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { type EngineHandles, startEngine } from "./engine.js";
import { setTenantPulsar } from "./pulsar-link.js";
import { openPulsarSession } from "./pulsar-session.js";
import { stickUserName } from "./pulsar-signing.js";
import { saveStickToken } from "./stick-pulsar-accounts.js";
import { ensureStickSetup } from "./stick-setup.js";
import { engineUserId, registerTenant, type Tenant } from "./tenants.js";

// A Stick posts on the LinkedIn profile of the person who asked (Ray 2026-12-28), on the real engine and a real database,
// with a made-up LinkedIn, made-up people and a made-up picture. Ann connected her LinkedIn; Ben, who works with the same
// Stick, did not. The other Stick has a chat of its own with a picture of its own.
const ORIGIN = "http://127.0.0.1:5173";
const ENGINE_SECRET = "engine-secret-for-tests-" + "linkedin";
const AUTH_SECRET = "auth-secret-for-tests-" + "linkedin-0000-0000";
const PUBLIC_KEY = Buffer.alloc(32, 7).toString("base64");
const PNG = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from("the picture of the shop")]);
const KEY = "made-up-key";

type Sent = { url: string; method: string; body: unknown };

describe("a Stick posts on LinkedIn", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  let pulsar: Server;
  let tenant: Tenant;
  const people: Record<string, string> = {};
  const sticks: Record<string, string> = {};
  const pictures: Record<string, string> = {};
  let sent: Sent[] = [];
  let seq = 1000;
  const realFetch = globalThis.fetch;

  const thread = async (stick: string) => (await prisma.thread.findFirstOrThrow({ where: { botId: sticks[stick]! } })).id;
  const run = async (stick: string, who: string) => {
    const at = { spaceId: tenant.spaceId, botId: sticks[stick]!, threadId: await thread(stick), userId: people[who]!, status: "completed" };
    const task = await prisma.task.create({ data: { ...at, prompt: "x" } });
    return (await prisma.run.create({ data: { ...at, taskId: task.id, trigger: "user" } as never })).id;
  };
  /** One tool call of a run, by the route the run's own tools use once the person said yes. */
  const call = async (stick: string, who: string, tool: string, args: Record<string, unknown>, someoneElse = false) => {
    const res = await handles.app.request("/internal/stick-tools/call", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${ENGINE_SECRET}` },
      body: JSON.stringify({ stick_id: sticks[stick], thread_id: await thread(stick), run_id: await run(stick, who), someone_else: someoneElse, tool, args }),
    });
    const text = await res.text();
    expect(text).not.toContain(KEY);
    return JSON.parse(text) as { result?: Record<string, unknown>; error?: string };
  };
  /** The question, as the card shows it. */
  const question = async (stick: string, who: string, args: Record<string, unknown>) =>
    (await sticksAskWords.write!({ tool: "linkedin_post", args, text: "Allow Linkedin post?", detail: "", reason: "", stick: sticks[stick]!, thread: await thread(stick), run: await run(stick, who), someoneElse: false }))!;
  const wrote = () => sent.filter((s) => s.method !== "GET");

  beforeAll(async () => {
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.hostname !== "api.linkedin.com") return realFetch(input, init);
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${KEY}`);
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : init?.body;
      sent.push({ url: `${url.pathname}${url.search}`, method: init?.method ?? "GET", body });
      if (url.pathname === "/v2/userinfo") return Response.json({ sub: "p-ann", name: "Ann Example" });
      if (url.pathname === "/v2/assets")
        return Response.json({ value: { asset: "urn:li:digitalmediaAsset:A1", uploadMechanism: { "com.linkedin.digitalmedia.uploading.MediaUploadHttpRequest": { uploadUrl: "https://api.linkedin.com/mediaUpload/A1" } } } });
      if (url.pathname === "/v2/ugcPosts") return new Response("{}", { status: 201, headers: { "x-restli-id": "urn:li:share:77" } });
      return new Response(null, { status: 201 });
    });
    pulsar = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const { cmd = "" } = JSON.parse(raw || "{}") as { cmd?: string };
        res.setHeader("content-type", "application/json");
        const reply = (message: unknown) => res.end(JSON.stringify({ message }));
        if (req.url === "/sticks/directors") return res.end(JSON.stringify({ ok: true }));
        const ann = String(req.headers["x-requested-by"] ?? "").toLowerCase() === "ann@acme.co";
        if (cmd === "api.connectors.linkedin.status") return reply(ann ? { connected: true } : { connected: false, sign_in_ready: true });
        if (cmd === "api.connectors.linkedin.connection")
          return reply(ann ? { connection: { provider: "linkedin", access_token: KEY, person_id: "p-ann", expires_at: Math.floor(Date.now() / 1000) + 86_400 } } : { status: "error", message: "Connect this app first." });
        reply({});
      });
    });
    await new Promise<void>((done) => pulsar.listen(0, "127.0.0.1", done));
    const pulsarUrl = `http://127.0.0.1:${(pulsar.address() as AddressInfo).port}`;
    dataDir = await mkdtemp(join(tmpdir(), "sticks-linkedin-data-"));
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-linkedin-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString(), STICKS_ENGINE_URL: "https://engine.example.com", STICKS_PULSAR_URL: pulsarUrl },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN, authSecret: AUTH_SECRET },
    });
    prisma = asSystem(handles.prisma);
    tenant = await registerTenant(handles.sql, { tenant: "acme", site: "acme.usesticks.com", company: "Acme", publicKey: PUBLIC_KEY });
    await setTenantPulsar(handles.sql, "acme", pulsarUrl);
    for (const email of ["ann@acme.co", "ben@acme.co"]) {
      const id = engineUserId(tenant, email);
      await openPulsarSession(handles.sql, { user: email, role: "owner", tenant: "acme", guest: false } as never, AUTH_SECRET, new Date(), { orgId: tenant.orgId, spaceId: tenant.spaceId, userId: id, userPrefix: tenant.userPrefix, platform: tenant.platform });
      people[email.split("@")[0]!] = id;
    }
    for (const name of ["lebo", "thabo"]) {
      const id = (sticks[name] = randomUUID());
      await handles.sql(
        `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, 'Marketing', '', '#A97EFE', now(), now())`,
        [id, tenant.spaceId, people.ann, name],
      );
      await ensureStickSetup(handles.sql, { id, spaceId: tenant.spaceId, userId: people.ann! });
      await saveStickToken(handles.sql, id, stickUserName(id), `stk_${id}`, ENGINE_SECRET);
      // A picture that stands in this Stick's chat.
      const at = { spaceId: tenant.spaceId, userId: people.ann! };
      const stored = await handles.artifacts.put({ name: `${name}.png`, mimeType: "image/png", bytes: PNG }, { ...at, operationId: name, traceId: name, signal: new AbortController().signal });
      const row = await prisma.artifact.create({ data: { ...at, botId: id, name: `${name}.png`, mimeType: "image/png", size: PNG.length, hash: stored.hash, storageKey: stored.id } });
      pictures[name] = row.id;
      await prisma.message.create({ data: { threadId: await thread(name), seq: (seq += 1), role: "bot", botId: id, blocks: [{ kind: "image", artifactId: row.id, mimeType: "image/png", name: `${name}.png` }] } });
    }
  }, 600_000);

  afterAll(async () => {
    vi.unstubAllGlobals();
    await handles?.stop();
    await pg?.stop();
    await new Promise((done) => pulsar.close(done));
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
    askAnswerHooks.length = 0;
  });

  beforeEach(() => {
    sent = [];
  });

  const POST = { profile: "p-ann", text: "We opened the new shop.\n\nCome and see it." };

  it("the question says whose profile it is, who sees it and the picture, and leaves the words to change; asking posts nothing", async () => {
    const plain = await question("lebo", "ann", POST);
    expect(plain).toMatchObject({ yes: true, text: "Post this on Ann Example's LinkedIn profile, for everyone to see?", post: "text" });
    const pic = await question("lebo", "ann", { ...POST, picture: pictures.lebo });
    expect(pic).toMatchObject({ yes: true, picture: { artifactId: pictures.lebo, name: "lebo.png" } });
    expect(wrote()).toEqual([]);
  });

  it("there is no yes for somebody who hasn't connected it, for another profile, or for a picture of another chat", async () => {
    expect((await question("lebo", "ben", POST)).yes).toBe(false);
    expect((await question("lebo", "ann", { ...POST, profile: "p-ben" })).yes).toBe(false);
    for (const picture of [pictures.thabo, "nope", "../secrets"]) expect((await question("lebo", "ann", { ...POST, picture })).yes, picture).toBe(false);
    expect(wrote()).toEqual([]);
  });

  it("after the yes exactly that goes up, with the picture's own bytes", async () => {
    const { result, error } = await call("lebo", "ann", "linkedin_post", { ...POST, picture: pictures.lebo });
    expect(error).toBeUndefined();
    expect(result).toMatchObject({ posted: true });
    // LinkedIn lets us keep nothing of its answer, so its number of the post stays out.
    expect(JSON.stringify(result)).not.toContain("77");
    const [place, put, post, ...more] = wrote();
    expect(more).toEqual([]);
    expect(place!.url).toBe("/v2/assets?action=registerUpload");
    expect([put!.method, Buffer.from(put!.body as Uint8Array).equals(PNG)]).toEqual(["PUT", true]);
    expect(post).toMatchObject({ url: "/v2/ugcPosts", body: { author: "urn:li:person:p-ann", specificContent: { "com.linkedin.ugc.ShareContent": { shareCommentary: { text: POST.text }, shareMediaCategory: "IMAGE" } } } });
  });

  it("nothing goes up on Ann's profile for Ben, for somebody else in a shared chat, or with a picture of another chat", async () => {
    for (const [who, elsewhere] of [["ben", false], ["ann", true]] as const) {
      const out = await call("lebo", who, "linkedin_post", POST, elsewhere);
      expect(out.result ?? {}).not.toHaveProperty("posted");
      expect(sent).toEqual([]);
    }
    expect((await call("lebo", "ann", "linkedin_post", { ...POST, picture: pictures.thabo })).error).toContain("not in this chat");
    expect((await call("lebo", "ann", "linkedin_post", { ...POST, profile: "p-ben" })).error).toContain("Another LinkedIn profile");
    expect(wrote()).toEqual([]);
  });

  it("a caller without the engine's own key gets nothing", async () => {
    const res = await handles.app.request("/internal/plugin-tools/linkedin_post", { method: "POST", body: JSON.stringify(POST), headers: { "x-sticks-stick": sticks.lebo!, "x-sticks-requested-by": "ann@acme.co" } });
    expect(res.status).toBe(401);
    expect(sent).toEqual([]);
  });
});
