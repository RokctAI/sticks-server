import { pulsarNameFor } from "./asker.js";
import { packStore } from "./tender-pack.js";
import { wordsOfPerson } from "./tender-said.js";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { asSystem, runAsSystem } from "../../../packages/db/src/database/row-security.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { askAnswerHooks } from "../../../packages/db/src/threads/thread-ask.ts";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { type EngineHandles, startEngine } from "./engine.js";
import { saveSitePlan } from "./features.js";
import { openPulsarSession } from "./pulsar-session.js";
import { setTenantPulsar } from "./pulsar-link.js";
import { stickUserName } from "./pulsar-signing.js";
import { saveStickToken } from "./stick-pulsar-accounts.js";
import { ensureStickSetup } from "./stick-setup.js";
import { TENDER_ASKS_TABLE_SQL, tenderAskText } from "./tender-asks.js";
import { tenderAskStore } from "./tender-ask-store.js";
import { engineUserId, registerTenant, type Tenant } from "./tenants.js";

// After the owner's yes to a tender, the Stick's own tasks reach the project (agent queue item 963), on the real engine
// and a real database: the card, the owner's tap, what the Stick is told, and the tool call it is told to make. No row
// is switched on by hand. Pulsar is a stand-in with the rules of the plugins repo's tenders/pulsar/cmds.py tender_plan.
const ORIGIN = "http://127.0.0.1:5173";
const ENGINE_SECRET = "engine-secret-for-tests-" + "tender-plan";
const AUTH_SECRET = "auth-secret-for-tests-" + "tender-plan-0000-0000";
const PUBLIC_KEY = Buffer.alloc(32, 7).toString("base64");
const TOOLS = ["tenders_prefs", "tenders_read", "tenders_checklist", "tenders_pack", "tenders_plan", "tenders_submit", "tenders_submitted", "tenders_equity"];

type Task = { subject: string; due?: string; waits: string[] };
type Business = { tenant: Tenant; stick: string; owner: string; accepted: Set<string>; projects: Record<string, Task[]> };

describe("a Stick's plan reaches the project of a tender its owner accepted", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  let pulsar: Server;
  const at: Record<string, Business> = {};

  /** The stand-in's answer to one call of a business's own Stick. */
  const answer = (b: Business, cmd: string, p: Record<string, any>): unknown => {
    const key = `${p.kind ?? "tender"}:${p.slug}`;
    if (cmd === "api.sticks.tenders.answer") {
      if (p.answer !== "accept") return { status: "declined" };
      b.accepted.add(key);
      b.projects[key] = [{ subject: "Get tax clearance ready", waits: [] }];
      return { status: "accepted", project: { name: `PROJ-${p.slug}`, title: "Fix the road", deadline: "2027-01-28", tasks: [], source: p.slug } };
    }
    if (cmd === "api.sticks.tenders.files") return b.accepted.has(key) ? { status: "ok", facts: { title: "Fix the road", number: "R 24" }, files: [] } : { status: "error", message: "Only an accepted tender has documents to read." };
    if (cmd === "api.sticks.tenders.business") return { status: "ok", facts: { name: `${b.tenant.tenant} Ltd` }, papers: {} };
    if (cmd !== "api.sticks.tenders.plan") return {};
    if (!b.accepted.has(key)) return { status: "error", message: `Only an accepted ${p.kind ?? "tender"} has a project to plan.` };
    const have = b.projects[key]!;
    const added: string[] = [];
    const skipped: string[] = [];
    for (const t of p.tasks as Array<{ id: string; subject: string; due?: string; depends_on?: string[] }>) {
      if (have.some((h) => h.subject === t.subject)) skipped.push(t.subject);
      else {
        have.push({ subject: t.subject, ...(t.due ? { due: t.due } : {}), waits: t.depends_on ?? [] });
        added.push(t.subject);
      }
    }
    return { status: "planned", project: `PROJ-${p.slug}`, added, skipped };
  };

  const signUp = async (name: string, person: string): Promise<void> => {
    const site = `${name}.usesticks.com`;
    const tenant = await registerTenant(handles.sql, { tenant: name, site, company: name, publicKey: PUBLIC_KEY });
    await setTenantPulsar(handles.sql, name, `http://127.0.0.1:${(pulsar.address() as AddressInfo).port}`);
    const owner = engineUserId(tenant, person);
    await openPulsarSession(handles.sql, { user: person, role: "owner", tenant: name, guest: false } as never, AUTH_SECRET, new Date(), { orgId: tenant.orgId, spaceId: tenant.spaceId, userId: owner, userPrefix: tenant.userPrefix, platform: tenant.platform });
    const stick = randomUUID();
    await handles.sql(
      `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "createdAt", "updatedAt") VALUES ($1, $2, $3, 'Lebo', 'Chief of Staff', '', '#A97EFE', now(), now())`,
      [stick, tenant.spaceId, owner],
    );
    await ensureStickSetup(handles.sql, { id: stick, spaceId: tenant.spaceId, userId: owner });
    await saveStickToken(handles.sql, stick, stickUserName(stick), `stk_${stick}`, ENGINE_SECRET);
    at[name] = { tenant, stick, owner, accepted: new Set(), projects: {} };
  };
  const aRun = async (b: Business) => {
    const { id: threadId } = await prisma.thread.findFirstOrThrow({ where: { botId: b.stick } });
    const where = { spaceId: b.tenant.spaceId, botId: b.stick, threadId, userId: b.owner, status: "completed" };
    const task = await prisma.task.create({ data: { ...where, prompt: "x" } as never });
    return prisma.run.create({ data: { ...where, taskId: task.id, trigger: "user" } as never });
  };
  const call = async (b: Business, tool: string, args: Record<string, unknown>, key = ENGINE_SECRET) => {
    const run = await aRun(b);
    const res = await handles.app.request("/internal/stick-tools/call", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({ stick_id: b.stick, thread_id: run.threadId, run_id: run.id, someone_else: false, tool, args }),
    });
    return { status: res.status, ...((await res.json()) as { result?: Record<string, unknown>; error?: string }) };
  };
  const hidden = async (b: Business) => {
    const run = await aRun(b);
    const q = new URLSearchParams({ stick: b.stick, run: run.id, someone_else: "0" });
    const res = await handles.app.request(`/internal/stick-tools/hidden?${q}`, { headers: { authorization: `Bearer ${ENGINE_SECRET}` } });
    return ((await res.json()) as { hidden: string[] }).hidden.filter((name) => name.startsWith("tenders_")).sort();
  };
  /** The card in the chat and the owner's tap on it, through the engine's own hook. Answers what the Stick is told. */
  const accept = async (b: Business, kind: "tender" | "grant", slug: string): Promise<string> => {
    const store = tenderAskStore({ prisma: handles.prisma, realtime: { publish: async () => {} } as never, enqueue: async () => {} });
    const { text, detail, tender } = tenderAskText(kind, { slug, title: "Fix the road", closing_date: "2027-01-28" });
    const lead = { id: b.stick, spaceId: b.tenant.spaceId, userId: b.owner };
    const card = (await runAsSystem("test", () => store.postAsk(lead, text, detail, tender)))!;
    await handles.sql(`INSERT INTO sticks_tender_asks (bot_id, kind, slug, run_id, message_id) VALUES ($1, $2, $3, $4, $5)`, [b.stick, kind, slug, card.runId, card.messageId]);
    const input = { spaceId: b.tenant.spaceId, runId: card.runId, messageId: card.messageId, answeredByUserId: b.owner, answer: "accept" };
    let taken = false;
    for (const hook of askAnswerHooks) if (!taken) taken = Boolean(await hook(input as never));
    expect(taken).toBe(true);
    const run = await prisma.run.findFirstOrThrow({ where: { botId: b.stick, trigger: "follow_up" }, include: { task: true }, orderBy: { createdAt: "desc" } });
    return run.task.prompt;
  };

  beforeAll(async () => {
    pulsar = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        const { cmd = "", payload = {} } = JSON.parse(raw || "{}") as { cmd?: string; payload?: Record<string, unknown> };
        // Whose call it is comes from the Stick's own key, never from the call's words.
        const b = Object.values(at).find((x) => String(req.headers.authorization ?? "").includes(`stk_${x.stick}`));
        res.end(JSON.stringify(req.url === "/sticks/directors" ? { ok: true } : { message: b ? answer(b, cmd, payload) : {} }));
      });
    });
    await new Promise<void>((done) => pulsar.listen(0, "127.0.0.1", done));
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-tender-plan-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-tender-plan-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString(), STICKS_ENGINE_URL: "https://engine.example.com", STICKS_PULSAR_URL: `http://127.0.0.1:${(pulsar.address() as AddressInfo).port}` },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN, authSecret: AUTH_SECRET },
    });
    prisma = asSystem(handles.prisma);
    await handles.sql(TENDER_ASKS_TABLE_SQL, []);
    await signUp("acme", "ann@acme.co");
    await signUp("globex", "gugu@globex.co");
  }, 600_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await new Promise((done) => pulsar.close(done));
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
    askAnswerHooks.length = 0;
  });

  it("every Stick has the tender tools from the start, with nothing switched on by hand", async () => {
    expect(await hidden(at.acme!)).toEqual([]);
  });

  for (const [kind, slug] of [["tender", "road-24"], ["grant", "seed-fund"]] as const) {
    it(`an accepted ${kind}: the Stick is told the call, and the call puts its tasks on the project`, async () => {
      const b = at.acme!;
      const told = await accept(b, kind, slug);
      const said = /call (\w+) once, with slug "([^"]+)" and kind (\w+)/.exec(told)!;
      expect(said.slice(1)).toEqual(["tenders_plan", slug, kind]);
      const tasks = [
        { id: "a", subject: "Fill in the forms", due: "2027-01-20" },
        { id: "b", subject: "Hand in the final pack", due: "2027-01-27", depends_on: ["a"] },
      ];
      const plan = () => call(b, said[1]!, { slug: said[2], kind: said[3], tasks });
      expect(await plan()).toMatchObject({ status: 200, result: { message: { status: "planned", added: ["Fill in the forms", "Hand in the final pack"], skipped: [] } } });
      const onProject = [
        { subject: "Get tax clearance ready", waits: [] },
        { subject: "Fill in the forms", due: "2027-01-20", waits: [] },
        { subject: "Hand in the final pack", due: "2027-01-27", waits: ["a"] },
      ];
      expect(b.projects[`${kind}:${slug}`]).toEqual(onProject);
      // Planned again: nothing twice.
      expect(await plan()).toMatchObject({ status: 200, result: { message: { added: [] } } });
      expect(b.projects[`${kind}:${slug}`]).toEqual(onProject);
    });
  }

  it("nothing is planned without the owner's yes, by another business, or by a caller without the engine's key", async () => {
    const tasks = [{ id: "x", subject: "Not ours" }];
    const before = JSON.stringify(at.acme!.projects);
    expect((await call(at.acme!, "tenders_plan", { slug: "never-accepted", tasks })).result).toMatchObject({ message: { status: "error" } });
    // The other business's Stick goes to its own Pulsar, whatever ids it sends along.
    expect((await call(at.globex!, "tenders_plan", { slug: "road-24", stick_id: at.acme!.stick, tasks })).result).toMatchObject({ message: { status: "error" } });
    expect((await call(at.acme!, "tenders_plan", { slug: "road-24", tasks }, "a-guess")).status).toBe(401);
    const straight = await handles.app.request("/internal/tenders/plan", { method: "POST", headers: { "content-type": "application/json", "x-sticks-stick": at.acme!.stick }, body: JSON.stringify({ slug: "road-24", tasks }) });
    expect(straight.status).toBe(401);
    expect(JSON.stringify(at.acme!.projects)).toBe(before);
    expect(at.globex!.projects).toEqual({});
  });

  it("the documents and the pack open for the business that accepted, for nobody else, and each keeps its own list (tender-tools.ts)", async () => {
    const acme = at.acme!;
    const globex = at.globex!;
    expect(await call(acme, "tenders_read", { slug: "road-24" })).toMatchObject({ status: 200, result: { tender: { number: "R 24" }, files: [], nothing: expect.any(String) } });
    for (const tool of ["tenders_read", "tenders_checklist", "tenders_pack"]) {
      const args = { slug: "road-24", items: [{ need: "x", kind: "rule", file: "1", words: "x" }] };
      expect((await call(globex, tool, args)).error, tool).toContain("Only an accepted tender");
      expect((await call(acme, tool, args, "a-guess")).status, tool).toBe(401);
      const path = `/internal/tenders/${tool.slice("tenders_".length)}`;
      const straight = tool === "tenders_read" ? await handles.app.request(`${path}?slug=road-24`, { headers: { "x-sticks-stick": acme.stick } }) : await handles.app.request(path, { method: "POST", headers: { "content-type": "application/json", "x-sticks-stick": acme.stick }, body: JSON.stringify(args) });
      expect(straight.status, tool).toBe(401);
    }
    expect((await call(acme, "tenders_pack", { slug: "road-24" })).error).toContain("no checklist yet");
    // On a real database: one business's lines and facts are never another's.
    const store = packStore(handles.sql);
    const line = { need: "Tax clearance", must: true, kind: "paper" as const, file: "1", page: 3, words: "a valid tax clearance" };
    await store.keep(acme.tenant.orgId, "tender", "road-24", [line], false);
    await store.keep(acme.tenant.orgId, "tender", "road-24", [{ ...line, page: 4 }, { ...line, need: "CSD" }], false);
    expect((await store.checklist(acme.tenant.orgId, "tender", "road-24")).map((i) => [i.need, i.page])).toEqual([["Tax clearance", 4], ["CSD", 3]]);
    expect(await store.checklist(globex.tenant.orgId, "tender", "road-24")).toEqual([]);
    expect(await store.say(acme.tenant.orgId, { csd_number: "MAAA0123456", cellphone: "082 1" })).toEqual({ csd_number: "MAAA0123456", cellphone: "082 1" });
    expect(await store.say(acme.tenant.orgId, { cellphone: "" })).toEqual({ csd_number: "MAAA0123456" });
    expect(await store.facts(globex.tenant.orgId)).toEqual({});
    // References and people stand beside those facts; what is said again takes the place of the old list.
    await store.sayWork(acme.tenant.orgId, { references: [{ client: "Vhembe District" }], people: [{ name: "Sipho" }] });
    expect(await store.sayWork(acme.tenant.orgId, { people: [{ name: "Naledi" }] })).toEqual({ references: [{ client: "Vhembe District" }], people: [{ name: "Naledi" }] });
    expect((await store.say(acme.tenant.orgId, { cellphone: "082 1" }))).toMatchObject({ csd_number: "MAAA0123456", cellphone: "082 1" });
    expect(await store.work(acme.tenant.orgId)).toMatchObject({ people: [{ name: "Naledi" }] });
    expect(await store.work(globex.tenant.orgId)).toEqual({});
  });

  it("the final Submit stays locked while the card leaves out what the bid's last pack still misses (tender-open.ts)", async () => {
    const acme = at.acme!;
    const globex = at.globex!;
    const submit = async (b: Business, more: Record<string, unknown>) => {
      const res = await handles.app.request("/internal/tenders/submit", {
        method: "POST",
        headers: { "content-type": "application/json", "x-sticks-stick": b.stick, authorization: `Bearer ${ENGINE_SECRET}` },
        body: JSON.stringify({ portal_url: "https://www.etenders.gov.za/bid/final", tender: "R 24", closes: "2027-01-28", files: ["pack.pdf"], ...more }),
      });
      return { status: res.status, body: (await res.json()) as { error?: string; status?: string } };
    };
    // A table from before the open lines were kept: the column comes by itself, and such a bid goes as before.
    await handles.sql(`ALTER TABLE sticks_tender_packs DROP COLUMN IF EXISTS open`);
    const store = packStore(handles.sql);
    expect(await store.openOf(acme.tenant.orgId, "road-24")).toBeNull();
    expect((await submit(acme, {})).status).toBe(200);
    await store.leaveOpen(acme.tenant.orgId, "tender", "road-24", ["B-BBEE certificate: missing"]);
    expect(await submit(acme, { slug: "road-24" })).toMatchObject({ status: 409, body: { error: expect.stringContaining("B-BBEE certificate: missing") } });
    expect((await submit(acme, {})).body.error).toContain("Say which bid this is");
    expect((await submit(acme, { slug: "road-24", still_open: ["B-BBEE certificate: missing"] })).body.status).toBe("approved");
    // Put right, and nothing has to be said; a funder's form has no pack; another business hears nothing of it.
    expect((await submit(acme, { portal_url: "https://www.nefcorp.co.za/apply" })).status).toBe(200);
    await store.leaveOpen(acme.tenant.orgId, "tender", "road-24", []);
    expect((await submit(acme, { slug: "road-24" })).status).toBe(200);
    expect(await store.openOf(globex.tenant.orgId, "road-24")).toBeNull();
    expect((await submit(globex, {})).status).toBe(200);
  });

  it("what the owner wrote counts for the forms; what anybody else, the Stick or another business wrote doesn't (tender-said.ts)", async () => {
    const acme = at.acme!;
    const heard = (b: Business, by?: string) => wordsOfPerson({ query: handles.sql, prisma, asSystem: (fn) => runAsSystem("test", fn) }, b.stick, by);
    // The engine writes in this chat too (the work after the yes above), so a number somebody else just took is asked again.
    const say = async (b: Business, text: string, author: string | null, role = "user"): Promise<void> => {
      for (let left = 5; ; left--) {
        const taken = await sayOnce(b, text, author, role).then(() => false, (e: { code?: string }) => { if (e.code === "P2002" && left) return true; throw e; });
        if (!taken) return;
      }
    };
    const sayOnce = (b: Business, text: string, author: string | null, role: string) =>
      runAsSystem("test", async () => {
        const thread = (await prisma.thread.findFirst({ where: { botId: b.stick } }))!;
        const last = await prisma.message.findFirst({ where: { threadId: thread.id }, orderBy: { seq: "desc" }, select: { seq: true } });
        await prisma.message.create({ data: { threadId: thread.id, seq: (last?.seq ?? 0) + 1, role, blocks: [{ kind: "text", text }], ...(author ? { authorUserId: author } : {}) } });
      });
    await say(acme, "Our cell is 082 555 0101", acme.owner);
    await say(acme, "Our cell is 082 555 0199", null, "bot");
    await say(acme, "An automatic line", null);
    await say(at.globex!, "Our cell is 083 000 0000", at.globex!.owner);
    await say(acme, "I am from another business", at.globex!.owner);
    expect(await heard(acme)).toEqual(["Our cell is 082 555 0101"]);
    expect(await heard(acme, (await pulsarNameFor(handles.sql, acme.stick, acme.owner))!)).toEqual(["Our cell is 082 555 0101"]);
    expect(await heard(acme, "clerk")).toEqual([]);
    expect(await heard(at.globex!)).toEqual(["Our cell is 083 000 0000"]);
  });

  it("a business whose plan has no tenders is not offered the tools, and a call is refused", async () => {
    await saveSitePlan(handles.sql, "globex.usesticks.com", { allowed_plugins: ["email"] });
    expect(await hidden(at.globex!)).toEqual([...TOOLS].sort());
    expect(await call(at.globex!, "tenders_plan", { slug: "road-24", tasks: [{ id: "x", subject: "x" }] })).toMatchObject({ status: 403 });
    expect(await hidden(at.acme!)).toEqual([]);
  });
});
