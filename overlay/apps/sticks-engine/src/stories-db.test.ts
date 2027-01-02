import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { asSystem } from "../../../packages/db/src/database/row-security.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { askAnswerHooks } from "../../../packages/db/src/threads/thread-ask.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { creditsRunHook } from "./credits-run-hook.js";
import { type EngineHandles, startEngine } from "./engine.js";
import { startOnboardingSession } from "./onboarding-sessions.js";
import { CREDIT_PAUSED_TABLE_SQL } from "./pulsar-credits.js";
import { openPulsarSession } from "./pulsar-session.js";
import { Stories, type StoryDeps } from "./stories.js";
import { chargedAsk, storyOfRun, storyRun } from "./story-credits.js";
import { engineUserId, registerTenant, type Tenant } from "./tenants.js";

// A story for a business's news site (Ray 2027-01-02, "Build it"), on a real Postgres with the engine's own tables, tools,
// routes and answer path. GitHub, the model gateway and the pages are stand-ins; the town and everybody in it are made up.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const ENGINE_SECRET = "engine-secret-for-tests-" + "0168";
const AUTH_SECRET = "auth-secret-for-tests-" + "0168-0168-0168";
const PUBLIC_KEY = Buffer.alloc(32, 7).toString("base64");
const GATEWAY = "https://gateway.example";
const READER = "claude-haiku-4-5";
const WRITER = "claude-sonnet-5";
const NOTICE = "https://town.example/notice";
const PAPER = "https://paper.example/water";

const pages = vi.hoisted(() => new Map<string, { title: string; text: string }>());
vi.mock("../../../packages/adapters/src/web/web-provider-factory.ts", async (original) => {
  const real = await original<typeof import("../../../packages/adapters/src/web/web-provider-factory.ts")>();
  return {
    ...real,
    createWebProvider: (...args: Parameters<typeof real.createWebProvider>) =>
      Object.assign(real.createWebProvider(...args), {
        fetch: async ({ url }: { url: string }) => {
          const page = pages.get(url);
          if (!page) throw new Error("no such page");
          return { url, ...page };
        },
      }),
  };
});

const BODY = `Dorpsrivier opens 14 refill points on 13 March 2027, the town says in its notice. They cost R4.2 million and the water is free for everybody who comes with a bottle.

## What people say

"If the tap is clean I will use it," says the fruit seller Nomsa Dlela.`;
const GOOD = `TITLE: Fourteen places to fill a bottle\nSUMMARY: The town opens 14 refill points on 13 March 2027.\n\n${BODY}`;

describe("a story for the business's news site", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  const tenants: Record<string, Tenant> = {};
  const sticks: Record<string, string> = {};
  const people: Record<string, { id: string; bearer: string }> = {};
  const before = { url: process.env.STICKS_GATEWAY_URL, dir: process.env.STICKS_SECRETS_DIR, auto: process.env.STICKS_AUTO_MODELS };

  /** What stands on the site's main branch and on the stories' own, and what GitHub was asked to change. */
  let files: Record<string, string> = {};
  let branches: Record<string, Record<string, string>> = {};
  let changed: string[] = [];
  let host: Array<{ context: string; state: string; description?: string }> = [];
  let mergeSays = 201;
  /** The models: what each kind of ask gets back, and what was asked. */
  let writes: string[] = [];
  let checks: string[] = [];
  let stops = "NONE";
  let asked: Array<{ model: string; prompt: string }> = [];

  const github = (path: string, method: string, body: Record<string, unknown>): Response => {
    const say = (answer: unknown, status = 200) => new Response(JSON.stringify(answer), { status });
    if (path.endsWith("/access_tokens")) return say({ token: "ghs_1", expires_at: "2099-01-01T00:00:00Z" });
    if (!/^\/repos\/acme\/news/i.test(path)) return say({ message: "Not Found" }, 404);
    const rest = path.replace(/^\/repos\/acme\/news/i, "");
    if (method !== "GET") changed.push(`${method} ${rest}`);
    if (rest === "") return say({ full_name: "Acme/news", default_branch: "main" });
    const file = /^\/contents\/([^?]+)/.exec(rest)?.[1];
    if (file && method === "GET") return file in files ? say({ sha: `sha-${file}`, content: Buffer.from(files[file]!).toString("base64") }) : say({ message: "Not Found" }, 404);
    if (file && method === "PUT") {
      branches[String(body.branch)]![file] = Buffer.from(String(body.content), "base64").toString("utf8");
      return say({ commit: { sha: "c".repeat(40) } }, 201);
    }
    if (file && method === "DELETE") return say(delete files[file]);
    if (rest === "/git/ref/heads/main") return say({ object: { sha: "a".repeat(40) } });
    if (rest === "/git/refs") return say((branches[String(body.ref).replace("refs/heads/", "")] = {}), 201);
    if (rest.includes("/check-runs")) return say({ check_runs: [] });
    if (rest.includes("/status")) return say({ statuses: host });
    if (rest === "/merges") {
      if (mergeSays !== 201) return say({ message: "Merge conflict" }, mergeSays);
      Object.assign(files, branches[String(body.head)]);
      return say({ sha: "m" }, 201);
    }
    return say({});
  };
  const model = (body: { model: string; messages: Array<{ content: string }> }): Response => {
    const prompt = body.messages[0]!.content;
    asked.push({ model: body.model, prompt });
    const text = prompt.startsWith("Take from this page")
      ? prompt.includes(NOTICE)
        ? "14 points open on 13 March 2027 | Dorpsrivier opens 14 refill points on 13 March 2027\nThey cost R4.2 million | The points cost R4.2 million\nThe water is free | the water is free"
        : "Nomsa Dlela will use a clean tap | \"If the tap is clean I will use it,\" said Nomsa Dlela\nThe mayor stole it | the mayor stole the money"
      : prompt.startsWith("You write for") ? (writes.shift() ?? GOOD) : prompt.startsWith("Check this story") ? (checks.shift() ?? "OK") : stops;
    return new Response(JSON.stringify({ content: [{ type: "thinking", thinking: "hm" }, { type: "text", text }], usage: { input_tokens: 2000, output_tokens: 500 } }), { status: 200 });
  };

  const signUp = async (tenant: string, users: Record<string, string>) => {
    const site = `${tenant}.usesticks.com`;
    const { stickId } = await startOnboardingSession(handles.sql, `onboarding-token-0168-${tenant}`, AUTH_SECRET, new Date(), { tenant, site, company: tenant, aiEnabled: true });
    const t = (tenants[tenant] = await registerTenant(handles.sql, { tenant, site, company: tenant, publicKey: PUBLIC_KEY }));
    sticks[tenant] = stickId;
    for (const [user, role] of Object.entries(users)) {
      const s = await openPulsarSession(handles.sql, { user, role, tenant, guest: false } as never, AUTH_SECRET, new Date(), { orgId: t.orgId, spaceId: t.spaceId, userId: engineUserId(t, user), userPrefix: t.userPrefix, platform: t.platform });
      people[user] = { id: engineUserId(t, user), bearer: s.bearer };
    }
  };
  const makeRun = async (who: string, tenant = "acme") => {
    const bot = await prisma.bot.findUniqueOrThrow({ where: { id: sticks[tenant]! }, include: { thread: true } });
    const at = { spaceId: bot.spaceId, botId: bot.id, threadId: bot.thread!.id, userId: people[who]!.id, status: "running" };
    const task = await prisma.task.create({ data: { ...at, prompt: "Write about the water" } as never });
    return prisma.run.create({ data: { ...at, trigger: "user", taskId: task.id } as never });
  };
  const request = async (method: string, path: string, authorization?: string, body?: unknown) => {
    const res = await handles.app.request(path, { method, headers: { "content-type": "application/json", origin: ORIGIN, ...(authorization ? { authorization } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  };
  const tool = async (name: string, args: Record<string, unknown>, { who = "lebo", tenant = "acme", someone_else = false } = {}) => {
    const run = await makeRun(who, tenant);
    const r = await request("POST", "/internal/stick-tools/call", `Bearer ${ENGINE_SECRET}`, { stick_id: run.botId, thread_id: run.threadId, run_id: run.id, someone_else, tool: name, args });
    return { status: r.status, result: r.body.result as Record<string, unknown> | undefined, error: String(r.body.error ?? (r.body.result as Record<string, unknown>)?.error ?? "") };
  };
  const as = (who: string) => `Bearer ${people[who]!.bearer}`;
  type Row = Record<string, unknown> & { id: string; state: string; run_id: string; message_id: string; why: string };
  const story = async (id: unknown) => ((await handles.sql(`SELECT * FROM sticks_stories WHERE id = $1`, [id])) as Row[])[0]!;
  const until = async (id: unknown, state: string) => {
    for (let i = 0; i < 100; i += 1) {
      const s = await story(id);
      if (s.state === state && (state !== "asked" || s.message_id) && (state !== "building" || s.branch)) return s;
      if (s.state === "failed" && state !== "failed") throw new Error(`failed: ${s.why}`);
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`still ${(await story(id)).state}, not ${state}`);
  };
  const ASK = { repo: "acme/news", story: "What do the refill points mean for people here?", topic: "news", pages: [NOTICE, PAPER] };
  const write = async (more: Record<string, unknown> = {}) => {
    const r = await tool("write_story", { ...ASK, ...more });
    expect(r.error).toBe("");
    return String(r.result!.id);
  };
  const answer = async (by: string, s: Row, words: string) => {
    const input = { spaceId: tenants.acme!.spaceId, runId: s.run_id, messageId: s.message_id, answeredByUserId: people[by]!.id, answer: words };
    for (const hook of askAnswerHooks) if (await hook(input as never)) return true;
    return false;
  };
  const chat = async () => (await prisma.message.findMany({ where: { thread: { botId: sticks.acme! } }, orderBy: { seq: "asc" } })).map((m) => JSON.stringify(m.blocks)).join("\n");
  const told = async () => (await prisma.run.findMany({ where: { botId: sticks.acme!, trigger: "follow_up" }, include: { task: true }, orderBy: { createdAt: "asc" } })).map((r) => r.task.prompt).join("\n");
  const live = (on: boolean, who = "lebo") => request("POST", "/internal/story-sites", as(who), { repo: "Acme/news", live: on });
  /** The look of each minute, on the engine's own tables with the same GitHub. */
  let look: (now?: Date) => Promise<void>;

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-story-secrets-"));
    const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    const kept = { db_password: password, content_key: randomBytes(32).toString("base64"), engine_secret: ENGINE_SECRET, gateway_key: "gateway-key-for-tests", github_app_id: "1", github_app_private_key: key, github_app_slug: "sticks", github_app_client_id: "Iv1", github_app_client_secret: "made-up" };
    for (const [name, value] of Object.entries(kept)) await writeFile(join(secrets, name), value);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-story-data-"));
    const auto = `anthropic/${READER},anthropic/${WRITER}`;
    Object.assign(process.env, { STICKS_GATEWAY_URL: GATEWAY, STICKS_SECRETS_DIR: secrets, STICKS_AUTO_MODELS: auto });
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
      const to = String(url);
      const body = init?.body && typeof init.body === "string" && init.body.startsWith("{") ? JSON.parse(init.body) : {};
      if (to.startsWith("https://api.github.com")) return github(to.slice("https://api.github.com".length), init?.method ?? "GET", body);
      if (to.startsWith(GATEWAY)) return model(body);
      return real(url as string, init);
    });
    const looks: Array<() => void> = [];
    const every = globalThis.setInterval;
    const spy = vi.spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void, ms: number, ...rest: unknown[]) => {
      if (ms === 60_000) looks.push(fn);
      return every(fn, ms, ...(rest as []));
    }) as never);
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString(), STICKS_ENGINE_URL: "https://engine.example.com", STICKS_GATEWAY_URL: GATEWAY, STICKS_AUTO_MODELS: auto },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN, authSecret: AUTH_SECRET },
    });
    spy.mockRestore();
    look = async () => {
      for (const fn of looks) fn();
      await new Promise((r) => setTimeout(r, 400));
    };
    prisma = asSystem(handles.prisma);
    vi.spyOn(handles.jobs, "enqueue").mockResolvedValue(undefined as never);
    await signUp("acme", { lebo: "owner", sam: "member" });
    await signUp("juvo", { ann: "owner" });
    await handles.sql(`CREATE TABLE IF NOT EXISTS sticks_github_installs (org_id text, installation_id bigint, account text, updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (org_id, installation_id))`);
    await handles.sql(`INSERT INTO sticks_github_installs (org_id, installation_id, account) VALUES ($1, 5, 'Acme'), ($2, 6, 'Juvo')`, [tenants.acme!.orgId, tenants.juvo!.orgId]);
  }, 240_000);
  beforeEach(async () => {
    pages.clear();
    pages.set(NOTICE, { title: "Notice: refill points", text: "Dorpsrivier opens 14 refill points on 13 March 2027. The points cost R4.2 million, and the water is free." });
    pages.set(PAPER, { title: "What people say", text: "\"If the tap is clean I will use it,\" said Nomsa Dlela." });
    files = { "content/site.json": JSON.stringify({ name: "Dorpsrivier News", tagline: "For the people of the town", language: "en-ZA", address: "https://news.example", topics: { news: "News" } }) };
    branches = {};
    changed = [];
    host = [{ context: "Vercel", state: "success" }];
    mergeSays = 201;
    writes = [];
    checks = [];
    stops = "NONE";
    asked = [];
    for (const t of ["sticks_stories", "sticks_story_sites"]) await handles.sql(`DELETE FROM ${t}`).catch(() => undefined);
    await prisma.usageRecord.deleteMany({});
    await prisma.run.updateMany({ where: {}, data: { status: "completed" } });
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    for (const [name, was] of [["STICKS_GATEWAY_URL", before.url], ["STICKS_SECRETS_DIR", before.dir], ["STICKS_AUTO_MODELS", before.auto]] as const) was === undefined ? delete process.env[name] : (process.env[name] = was);
    await handles?.stop();
    await pg?.stop();
    for (const d of [secrets, dataDir]) if (d) await rm(d, { recursive: true, force: true });
  });

  it("is written from what stands on the pages, shown whole to the owner, and goes up on their yes", async () => {
    const id = await write();
    const s = await until(id, "asked");
    expect(s.facts).toHaveLength(4); // the one without the page's own words is out
    expect(await chat()).toContain('Should \\"Fourteen places to fill a bottle\\" go up on Dorpsrivier News?');
    expect(await chat()).toContain("says the fruit seller Nomsa Dlela");
    expect(changed).toEqual([]); // nothing on GitHub before the yes

    // Four small asks and one to the writer, all in the figures of this Stick.
    expect(asked.map((a) => a.model)).toEqual([READER, READER, WRITER, READER, READER]);
    const used = await prisma.usageRecord.findMany({ where: { runId: storyRun(id) } });
    expect(used).toHaveLength(5);
    expect(used.every((u) => u.botId === sticks.acme && u.operationKind === "story" && u.costUsd! > 0)).toBe(true);

    // Somebody who doesn't run the business can't put it up.
    expect(await answer("sam", s, "put_up")).toBe(true);
    expect((await story(id)).state).toBe("asked");
    await answer("lebo", s, "put_up");
    const up = await until(id, "building");
    expect(files["content/posts/fourteen-places-to-fill-a-bottle.md"]).toBeUndefined();
    await look();
    expect((await story(id)).state).toBe("live");
    const file = files["content/posts/fourteen-places-to-fill-a-bottle.md"]!;
    expect(file).toMatch(/^---\ntitle: Fourteen places to fill a bottle\ndate: \d{4}-\d\d-\d\d\n.*topic: news\nchecked: /s);
    expect(file).toContain("- [Notice: refill points](https://town.example/notice)");
    expect(changed.at(-1)).toBe(`DELETE /git/refs/heads/${String(up.branch)}`);
    expect(await chat()).toContain("https://news.example/posts/fourteen-places-to-fill-a-bottle");
    // Once: the card is answered and the next look finds nothing.
    await answer("lebo", s, "put_up");
    await look();
    expect(changed.filter((c) => c === "POST /merges")).toHaveLength(1);
  });

  it("goes up without the card once the owner turned that on, and only when nothing is wrong with it", async () => {
    await until(await write(), "asked");
    expect((await live(true, "sam")).status).toBe(403);
    expect((await live(true, "ann")).status).toBe(404);
    expect((await live(true)).body).toMatchObject({ sites: [{ repo: "Acme/news", name: "Dorpsrivier News", live: true }] });

    const first = await write();
    await until(first, "building");
    await look();
    expect((await request("GET", "/internal/story-sites", as("lebo"))).body).toMatchObject({ sites: [{ live: true, this_month: 1, stories: [{ id: first, title: "Fourteen places to fill a bottle", url: "https://news.example/posts/fourteen-places-to-fill-a-bottle" }] }] });

    // A doubt that stays, a child in it, and a check that can't be read: each comes to the owner.
    checks = ["WRONG | 14 points | 12 points", "WRONG | 14 points | 12 points"];
    expect(await until(await write(), "asked")).toMatchObject({ doubts: ["14 points: 12 points"] });
    writes = [GOOD.replace("R4.2 million", "R9 million"), GOOD.replace("R4.2 million", "R9 million")];
    expect((await until(await write(), "asked")).doubts).toEqual(["The number 9 stands on none of the pages."]);
    stops = "CHILD | the boy";
    expect(await until(await write(), "asked")).toMatchObject({ stops: ["CHILD"], doubts: [] });
    stops = "All fine!";
    expect((await until(await write(), "asked")).doubts).toHaveLength(1);

    stops = "NONE";
    // Turned off while the site's host still tries one: that one asks after all, and its yes puts it up.
    host = [{ context: "Vercel", state: "pending" }];
    const late = await write();
    await until(late, "building");
    await live(false);
    host = [{ context: "Vercel", state: "success" }];
    const merged = changed.filter((c) => c === "POST /merges").length;
    await look();
    const card = await until(late, "asked");
    expect(changed.filter((c) => c === "POST /merges")).toHaveLength(merged);
    await answer("lebo", card, "put_up");
    await until(late, "building");
    await look();
    expect((await story(late)).state).toBe("live");
    await until(await write(), "asked");
  });

  it("starts no more than twelve in a day", async () => {
    await until(await write(), "asked");
    await handles.sql(`INSERT INTO sticks_stories (id, space_id, repo, bot_id, user_id, story, topic, state) SELECT 'day-' || n, $1, 'Acme/news', $2, $3, 'What is new?', 'news', 'dropped' FROM generate_series(1, 11) n`, [tenants.acme!.spaceId, sticks.acme, people.lebo!.id]);
    expect((await tool("write_story", ASK)).error).toMatch(/12 stories were started/);
    await handles.sql(`UPDATE sticks_stories SET created_at = now() - interval '25 hours' WHERE id = 'day-1'`);
    await until(await write(), "asked");
  });

  it("is put right once before anybody sees it", async () => {
    await until(await write(), "asked");
    await live(true);
    writes = [GOOD.replace("14 refill points on 13 March", "24 refill points on 13 March"), GOOD];
    asked = [];
    await until(await write(), "building");
    expect(asked.filter((a) => a.model === WRITER)).toHaveLength(2);
    expect(asked.findLast((a) => a.model === WRITER)!.prompt).toContain("The number 24 stands on none of the pages.");
  });

  it("is written again from the same facts when the owner says what should be different", async () => {
    const s = await until(await write(), "asked");
    await answer("lebo", s, "Leave the price out");
    expect((await story(s.id)).state).toBe("dropped");
    expect(await told()).toContain(`again "${s.id}"`);
    asked = [];
    writes = [GOOD.replace("They cost R4.2 million and the", "The")];
    expect((await tool("write_story", { again: s.id })).error).toMatch(/Say in change/);
    expect((await tool("write_story", { again: s.id, change: "x" }, { who: "ann", tenant: "juvo" })).error).toMatch(/no story of this business/);
    const again = await write({ again: s.id, change: "Leave the price out" });
    await until(again, "asked");
    expect(asked[0]!.prompt).toMatch(/Leave the price out/);
    expect(asked.some((a) => a.prompt.startsWith("Take from this page"))).toBe(false);
  });

  it("comes to nothing with a reason that the Stick hears: too little to go by, a site that doesn't build, a merge that GitHub refuses", async () => {
    pages.clear();
    expect((await until(await write(), "failed")).why).toMatch(/don't open/);
    expect(await told()).toContain("is not on the site. Too little stands on these pages");

    pages.set(NOTICE, { title: "N", text: "Dorpsrivier opens 14 refill points on 13 March 2027. The points cost R4.2 million, and the water is free." });
    pages.set(PAPER, { title: "P", text: "\"If the tap is clean I will use it,\" said Nomsa Dlela." });
    await live(true);
    host = [{ context: "Vercel", state: "pending" }];
    const id = await write();
    await until(id, "building");
    await look();
    expect((await story(id)).state).toBe("building");
    host = [{ context: "Vercel", state: "failure", description: "Deployment has failed" }];
    await look();
    expect((await story(id)).why).toMatch(/could not be built with it: Vercel, "Deployment has failed"/);
    expect(Object.keys(files)).toEqual(["content/site.json"]);

    host = [{ context: "Vercel", state: "success" }];
    mergeSays = 409;
    const other = await write();
    await until(other, "building");
    await look();
    expect(await story(other)).toMatchObject({ state: "failed", live_at: null, why: expect.stringMatching(/Merge conflict/) });
  });

  it("is for the business's own people and its own news site, from real addresses, a few at a time", async () => {
    expect((await tool("write_story", ASK, { someone_else: true })).status).toBe(403);
    expect((await tool("write_story", ASK, { who: "ann", tenant: "juvo" })).error).toMatch(/not a news site that Sticks can write for/);
    expect((await tool("write_story", { ...ASK, repo: "acme/other" })).error).toMatch(/not a news site/);
    expect((await tool("write_story", { ...ASK, topic: "sport" })).error).toMatch(/topic is one of: news/);
    for (const wrong of [[], ["file:///etc/passwd"], Array.from({ length: 9 }, (_, i) => `${NOTICE}?${i}`)]) expect((await tool("write_story", { ...ASK, pages: wrong })).error).toMatch(/one to 8 addresses/);
    files["content/site.json"] = "{}";
    expect((await tool("write_story", ASK)).error).toMatch(/not a news site/);
    expect(asked).toEqual([]);
  });

  it("the tools are offered only where there is a news site, and its owner takes a story down at once", async () => {
    const offered = async (tenant: string, who: string, someone = "0") => {
      const run = await makeRun(who, tenant);
      const { body } = await request("GET", `/internal/stick-tools/hidden?${new URLSearchParams({ stick: run.botId, run: run.id, someone_else: someone })}`, `Bearer ${ENGINE_SECRET}`);
      return !(body.hidden as string[]).includes("write_story");
    };
    await handles.sql(`UPDATE plugin_draft SET status = 'approved' WHERE name = 'github'`);
    expect(await offered("acme", "lebo")).toBe(false);
    const id = await write();
    expect(await offered("acme", "lebo")).toBe(true);
    expect(await offered("acme", "lebo", "1")).toBe(false);
    expect(await offered("juvo", "ann")).toBe(false);

    await answer("lebo", await until(id, "asked"), "put_up");
    await until(id, "building");
    await look();
    expect((await tool("list_stories", {})).result).toMatchObject({ sites: [{ repo: "Acme/news", checked_stories_go_up_by_themselves: false }], stories: [{ id, state: "live" }] });
    expect((await tool("list_stories", {}, { who: "ann", tenant: "juvo" })).result).toEqual({ sites: [], stories: [] });
    const at = `/internal/stories/${id}/down`;
    expect((await request("POST", at, undefined, {})).status).toBe(403);
    expect((await request("POST", at, as("sam"), {})).status).toBe(403);
    expect((await request("POST", at, as("ann"), {})).status).toBe(404);
    expect(Object.keys(files)).toHaveLength(2);
    await handles.sql(`UPDATE sticks_stories SET bot_id = 'gone' WHERE id = $1`, [id]); // the Stick that wrote it was let go since
    expect((await request("POST", at, as("lebo"), {})).body).toMatchObject({ sites: [{ this_month: 0, stories: [] }] });
    expect(Object.keys(files)).toEqual(["content/site.json"]);
    expect((await request("POST", at, as("lebo"), {})).status).toBe(404);
  });

  it("is taken up again once when a restart cut it off", async () => {
    await until(await write(), "asked");
    await handles.sql(`INSERT INTO sticks_stories (id, space_id, repo, bot_id, user_id, story, topic, pages, moved_at) VALUES ('cut', $1, 'Acme/news', $2, $3, 'What is new?', 'news', $4::jsonb, now() - interval '20 minutes')`, [
      tenants.acme!.spaceId, sticks.acme, people.lebo!.id, JSON.stringify([{ url: NOTICE, title: "" }, { url: PAPER, title: "" }]),
    ]);
    await look();
    expect(await until("cut", "asked")).toMatchObject({ tries: 2 });
    await handles.sql(`UPDATE sticks_stories SET state = 'writing', moved_at = now() - interval '20 minutes' WHERE id = 'cut'`);
    await look();
    expect((await until("cut", "failed")).why).toMatch(/cut off twice/);
  });

  it("is paid by the business like a run of its own: reserved, settled at what was used, and refused without credits", async () => {
    await until(await write(), "asked");
    const calls: Array<[string, Record<string, unknown>]> = [];
    let refuse = false;
    const transport = { call: async (path: string, body: Record<string, unknown>) => (calls.push([path, body]), path === "/credits/reserve" && refuse ? { ok: false, reason: "tenant_credits_exhausted" } : { ok: true, block_micros: 400_000, balance_micros: 9_000_000 }) };
    const hook = creditsRunHook(transport as never, handles.sql, (run) => storyOfRun(handles.sql, run));
    const at = { spaceId: tenants.acme!.spaceId, botId: sticks.acme!, threadId: "t" };
    const askFor = (id: string) => chargedAsk({
      run: storyRun(id), observer: hook.observer({ userId: people.lebo!.id, spaceId: at.spaceId }), keep: async () => undefined, price: () => ({ input: 2, output: 10, cacheRead: 0, cacheWrite: 0 }),
      send: async (tier, _prompt, _max, answered) => (answered({ tier, answer: { usage: { input_tokens: 5000, output_tokens: 4000 } } }), "said"),
    });
    const tier = { provider: "anthropic", id: WRITER, family: "sonnet" };
    const { id } = ((await handles.sql(`SELECT id FROM sticks_stories LIMIT 1`)) as Array<{ id: string }>)[0]!;
    const ask = askFor(id);
    expect(await ask(tier, "x".repeat(3000), 4000)).toBe("said");
    expect(await ask(tier, "x", 4000)).toBe("said");
    await hook.finished({ runId: storyRun(id), ...at });
    expect(calls.filter(([p]) => p === "/credits/reserve")).toEqual([["/credits/reserve", { run: storyRun(id), stick: sticks.acme, user: people.lebo!.id }]]);
    expect(calls.at(-1)).toMatchObject(["/credits/settle", { run: storyRun(id), used_micros: 100_000 }]); // twice 5 credits

    refuse = true;
    await handles.sql(CREDIT_PAUSED_TABLE_SQL);
    await expect(askFor(id)(tier, "x", 100)).rejects.toThrow();
  });

  it("without a gateway's answer it says so, and a switch that a hand-written request sets is the owner's own only", async () => {
    const posted: string[] = [];
    const deps = { query: handles.sql, door: async () => undefined, log: () => undefined, startStick: async (_s: unknown, p: string) => void posted.push(p) } as unknown as StoryDeps;
    const bare = new Stories(deps);
    expect(await bare.setLive("nobody", "Acme/news", true, "x")).toBe(false);
    expect(await bare.setLive(tenants.acme!.spaceId, "Acme/news", "yes", "x")).toBe(false);
    expect((await request("POST", "/internal/story-sites", undefined, { repo: "Acme/news", live: true })).status).toBe(403);
    expect((await request("GET", "/internal/story-sites")).status).toBe(403);
  });
});
