import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { privateKeyFromRawBase64, signEnvelope } from "@rokct/hub-token";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { runAsSystem } from "../../../packages/db/src/database/row-security.ts";
import { pulsarNameFor } from "./asker.js";
import { businessChiefs } from "./business-chiefs.js";
import { type EngineHandles, startEngine } from "./engine.js";
import { suggestEquity, withdrawClosedEquity } from "./equity-asks.js";
import { LEAD_SPAWN_KEY } from "./hub-lead-stick.js";
import { SENIOR_CHIEF_SPAWN_KEY } from "./hub-team.js";
import { leadSticks } from "./lead-stick.js";
import { ensureMarketWatch, ensureMarketWatchRoutines, marketWatchId } from "./market-watch.js";
import { newBusinessChiefId } from "./new-business-chief.js";
import { pulsarFront, SIGN_IN_PATH } from "./pulsar-front.js";
import { sessionTokenFrom } from "./pulsar-session.js";
import type { NodeEnv } from "./serve.js";
import { ensureStickSetup } from "./stick-setup.js";
import { answerTenderAsk, giveBriefings, openEarlierProjects, planAccepted, raiseTenderAsks, readBriefings, settleTenderAsks, TENDER_ASKS_TABLE_SQL, type TenderAskDeps, tenderAskText, withdrawUnfitAsks } from "./tender-asks.js";
import { tenderAskStore } from "./tender-ask-store.js";
import { registerTenant } from "./tenants.js";

// Ray 2026-12-23, on a real Postgres with the whole engine: the hub's owner had every tender twice, at the lead of
// Sticks Platforms and at the senior chief of staff in the hub team's own space. What he sees is read the way the app
// reads it (bots/list, threads/get). Pulsar is a stand-in that, like the real one, answers per business.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const AUTH_SECRET = "auth-secret-for-tests-" + "2312-2312-2312";
const pair = generateKeyPairSync("ed25519");
const privateRaw = (pair.privateKey.export({ format: "der", type: "pkcs8" }) as Buffer).subarray(-32).toString("base64");
const publicRaw = (pair.publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("base64");
const HUB = "platform.usesticks.com";
const ACME = "acme.usesticks.com";
const T = (slug: string) => ({ slug, title: `Tender Opportunity: ${slug}`, institution: "City", closing_date: "2027-01-18" });

describe("each tender at one chief only, on a real database (Ray 2026-12-23)", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let databaseUrl: string;
  let handles: EngineHandles;
  let nonce = 0;
  const bearers: Record<string, string> = {};
  const sticks: Record<string, { id: string; spaceId: string; userId: string }> = {};
  const answers: Array<[string, string, string]> = [];
  const started: string[] = [];
  let investorsOpen = true;
  /** The calls made for a chief's owner: the chief and the name Pulsar is told. */
  const forOwner: Array<[string, string | undefined]> = [];
  const heard: Array<Record<string, unknown>> = [];
  /** What Pulsar still has without a plan at the hub's own business. Undefined: a Pulsar that doesn't know the call. */
  let unplanned: Array<Record<string, unknown>> | undefined;
  /** The picks of a chief's business, for matches with among; a chief not here has a Pulsar that doesn't know among. */
  const picksOf = new Map<string, string[]>();

  /** The engine from its start, as after a release. */
  const start = async () => {
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: databaseUrl, STICKS_ENGINE_URL: "https://engine.example" },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN, authSecret: AUTH_SECRET },
    });
  };
  const signIn = async (tenant: string, site: string, user: string) => {
    const now = Math.floor(Date.now() / 1000);
    const envelope = signEnvelope({ tenant, user, role: "Sticks Owner", exp: now + 300 }, {
      privateKey: privateKeyFromRawBase64(privateRaw), sender: { kind: "site", id: site }, nowSeconds: now, nonce: `n${(nonce += 1)}`,
    });
    const front = pulsarFront(handles.app, {
      query: handles.sql, authSecret: AUTH_SECRET, publicKey: () => undefined, sender: { kind: "site", id: "" }, tenant: "", env: { STICKS_HUB_TEAM_SPACE: "1", SANDBOX_PROVIDER: "fake" },
    });
    const authorization = `Bearer ${Buffer.from(JSON.stringify(envelope)).toString("base64url")}`;
    const res = await front.fetch(new Request(`http://engine${SIGN_IN_PATH}`, { method: "POST", headers: { authorization } }), {} as NodeEnv);
    expect(res.status).toBe(200);
    // This test hires its own chiefs, so the one that an owner's first sign-in makes (new-business-chief.ts) goes again.
    const [at] = (await handles.sql(`SELECT space_id FROM sticks_tenants WHERE tenant = $1`, [tenant])) as Array<{ space_id: string }>;
    await handles.sql(`DELETE FROM bots WHERE id = $1`, [newBusinessChiefId(at!.space_id)]);
    bearers[tenant] = ((await res.json()) as { token: string }).token;
    const raw = sessionTokenFrom(new Headers({ authorization: `Bearer ${bearers[tenant]}` }))!;
    return ((await handles.sql(`SELECT "userId" FROM session WHERE token = $1`, [raw])) as Array<{ userId: string }>)[0]!.userId;
  };
  const rpc = async <R>(who: string, space: string, procedure: string, json: unknown): Promise<R> => {
    const res = await handles.app.request(`/rpc/${procedure}`, {
      method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, authorization: `Bearer ${bearers[who]}`, "x-rakazo-space-id": space }, body: JSON.stringify({ json }),
    });
    const parsed = (await res.json()) as { json?: R };
    if (res.status >= 400) throw new Error(`${procedure} ${res.status}: ${JSON.stringify(parsed)}`);
    return parsed.json as R;
  };
  const deps = (): TenderAskDeps => {
    const store = tenderAskStore({ prisma: handles.prisma, realtime: { publish: async () => {} } as never, enqueue: async () => {} });
    const sys = <R>(fn: () => Promise<R>) => runAsSystem("test", fn);
    return {
      query: handles.sql,
      chiefs: () => businessChiefs(handles.sql),
      businessName: async (chief) => (chief.id === sticks.lead!.id ? "Sticks Platforms" : "Acme"),
      allowed: async () => true,
      pulsar: async (bot, cmd, payload) => {
        const business = bot === sticks.acme?.id ? "acme" : "hub";
        if (cmd === "api.sticks.tenders.matches" && payload.among !== undefined) {
          const picks = picksOf.get(bot);
          if (!picks) throw new Error("no such argument");
          const among = payload.among as string[];
          return { kind: payload.kind, fit: among.filter((slug) => picks.includes(slug)).map(T), unfit: among.filter((slug) => !picks.includes(slug)) };
        }
        if (cmd === "api.sticks.tenders.matches") {
          const done = answers.filter(([b]) => b === business).map(([, slug]) => slug);
          return { matches: (payload.kind === "tender" ? [T("road"), T("fence")] : [T("seed-fund")]).filter((m) => !done.includes(m.slug)) };
        }
        if (cmd === "api.sticks.tenders.unplanned") {
          if (!unplanned) throw new Error("no such call");
          return { unplanned: bot === sticks.lead!.id ? unplanned : [] };
        }
        if (cmd === "api.sticks.tenders.equity_check") return { status: "fits", slug: "second-line", offer: { title: "A second line", amount: "R2.5 million", funders: [{ name: "Made-up Fund", asks: ["Sales"] }] } };
        if (cmd === "api.sticks.tenders.equity_get") return { open: investorsOpen };
        if (cmd === "api.sticks.tenders.equity_shown") return { status: "ok" };
        answers.push([business, String(payload.slug), String(payload.answer)]);
        return { status: "accepted", project: null };
      },
      pulsarForOwner: async (lead, cmd, payload) => {
        if (cmd === "api.sticks.tenders.briefings_heard") {
          if (payload.done) heard.splice(0);
          return { heard: lead.id === sticks.lead!.id ? [...heard] : [] };
        }
        forOwner.push([lead.id, await pulsarNameFor(handles.sql, lead.id, lead.userId)]);
        return { briefings: [{ state: "reminder", title: "Bridge repairs", when: "2027-01-14 10:00", where: "Municipal Shelter", must: true }] };
      },
      localNow: () => "2027-01-13T09:00",
      postAsk: (lead, text, detail, tender, card) => sys(() => store.postAsk(lead, text, detail, tender, card)),
      postNote: (lead, text) => sys(() => store.postNote(lead, text)),
      closeAsk: (a) => sys(() => store.closeAsk(a)),
      copyAsk: (a, to) => sys(() => store.copyAsk(a, to)),
      withdrawAsk: (a) => sys(() => store.withdrawAsk(a)),
      startStick: async (lead) => void started.push(lead.id),
    };
  };
  /** As the engine did it before the rule: a card at this Stick, whoever else has one. */
  const oldCard = async (stick: string, slug: string, kind: "tender" | "grant" = "tender") => {
    const lead = sticks[stick]!;
    const { text, detail, tender } = tenderAskText(kind, T(slug));
    const ask = (await deps().postAsk(lead, text, detail, tender))!;
    await handles.sql(`INSERT INTO sticks_tender_asks (bot_id, kind, slug, run_id, message_id) VALUES ($1,$2,$3,$4,$5)`, [lead.id, kind, slug, ask.runId, ask.messageId]);
    return ask;
  };
  const cards = async () =>
    ((await handles.sql(`SELECT bot_id, slug, answer FROM sticks_tender_asks ORDER BY slug, bot_id`, [])) as Array<{ bot_id: string; slug: string; answer: string | null }>).map(
      (a) => `${Object.entries(sticks).find(([, s]) => s.id === a.bot_id)?.[0]}:${a.slug}:${a.answer}`,
    );
  /** One Stick as the app's home shows it. */
  const onHome = async (who: string, stick: string) => {
    const s = sticks[stick]!;
    const team = await rpc<Array<{ id: string; preview?: string; unread?: boolean; threadStatus?: string; status?: string }>>(who, s.spaceId, "bots/list", undefined);
    const b = team.find((x) => x.id === s.id)!;
    return { words: b.preview ?? "", dot: b.unread === true, waiting: (b.threadStatus ?? b.status) === "waiting_input" };
  };
  const by = async (where: string, value: string) =>
    ((await handles.sql(`SELECT id, "spaceId", "userId" FROM bots WHERE "${where}" = $1`, [value])) as Array<{ id: string; spaceId: string; userId: string }>)[0]!;

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-tenders-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    dataDir = await mkdtemp(join(tmpdir(), "sticks-tenders-data-"));
    databaseUrl = uri.toString();
    await start();
    await registerTenant(handles.sql, { tenant: "hub", site: HUB, company: "Sticks", publicKey: publicRaw });
    await registerTenant(handles.sql, { tenant: "acme", site: ACME, company: "Acme", publicKey: publicRaw });
    await signIn("hub", HUB, "Administrator");
    sticks.lead = await by("spawnKey", LEAD_SPAWN_KEY);
    sticks.senior = await by("spawnKey", SENIOR_CHIEF_SPAWN_KEY);
    await handles.sql(TENDER_ASKS_TABLE_SQL, []);
  }, 900_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  it("the hub's business has one chief, its lead; the senior chief of staff is nobody's", async () => {
    expect(sticks.senior!.spaceId).not.toBe(sticks.lead!.spaceId);
    // Why he saw doubles: there are two teams, so two leads, on the one business's Pulsar.
    expect((await leadSticks(handles.sql)).map((l) => l.spaceId).sort()).toEqual([sticks.lead!.spaceId, sticks.senior!.spaceId].sort());
    expect((await businessChiefs(handles.sql)).map((c) => c.id)).toEqual([sticks.lead!.id]);
  });

  it("the doubles go away by themselves: words, dot and waiting are gone at the senior chief, and stay at the lead", async () => {
    await oldCard("lead", "road");
    const double = await oldCard("senior", "road");
    expect(await onHome("hub", "senior")).toEqual({ words: expect.stringContaining("I found a tender"), dot: true, waiting: true });

    // The release that brings the rule starts the engine anew, and its first look settles what is there. A card that
    // only the senior chief of staff had goes to the lead as it is.
    await oldCard("senior", "bridge");
    await handles.stop();
    await start();
    expect(await settleTenderAsks(deps())).toBe(2);
    expect(await onHome("hub", "senior")).toEqual({ words: "", dot: false, waiting: false });
    expect(await onHome("hub", "lead")).toEqual({ words: "2 opportunities for you", dot: true, waiting: true });
    expect(await cards()).toEqual(["lead:bridge:null", "lead:road:null"]);
    // A tap on a phone that still showed the old card does nothing here and is no answer.
    expect(await answerTenderAsk(deps(), { spaceId: sticks.senior!.spaceId, runId: double.runId, messageId: double.messageId, answeredByUserId: sticks.senior!.userId, answer: "accept" })).toBe(false);
    expect(answers).toEqual([]);
  });

  it("a word the senior chief of staff wrote itself keeps its place and its dot", async () => {
    await deps().postNote(sticks.senior!, "Two businesses signed up yesterday.");
    await oldCard("senior", "road");
    expect(await settleTenderAsks(deps())).toBe(1);
    expect(await onHome("hub", "senior")).toEqual({ words: "Two businesses signed up yesterday.", dot: true, waiting: false });
  });

  it("the daily round brings what is new to the lead alone, naming the business", async () => {
    expect(await raiseTenderAsks(deps(), { day: "2026-12-24", hour: 9 })).toBe(2);
    expect(await cards()).toEqual(["lead:bridge:null", "lead:fence:null", "lead:road:null", "lead:seed-fund:null"]);
    // Ray 2026-12-24: several of them never say which kind; he saw a grant, and then a tender opened.
    expect((await onHome("hub", "lead")).words).toBe("4 opportunities for you");
    expect((await onHome("hub", "senior")).waiting).toBe(false);
    expect(await raiseTenderAsks(deps(), { day: "2026-12-25", hour: 9 })).toBe(0);
  });

  it("another business with no chief gets nothing; once it has one, that chief brings its own, and each answers for itself", async () => {
    const userId = await signIn("acme", ACME, "thabo@acme.co");
    await raiseTenderAsks(deps(), { day: "2026-12-26", hour: 9 });
    expect(await cards()).toHaveLength(4);

    const [space] = (await handles.sql(`SELECT space_id AS "spaceId" FROM sticks_tenants WHERE tenant = 'acme'`, [])) as Array<{ spaceId: string }>;
    const now = new Date();
    sticks.acme = { id: randomUUID(), spaceId: space!.spaceId, userId };
    await handles.sql(
      `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "createdAt", "updatedAt") VALUES ($1,$2,$3,'Zola','Chief of Staff','You are Zola.','#3E63DD',$4,$4)`,
      [sticks.acme.id, sticks.acme.spaceId, userId, now],
    );
    await ensureStickSetup(handles.sql, sticks.acme, now, { SANDBOX_PROVIDER: "fake" });
    expect(await raiseTenderAsks(deps(), { day: "2026-12-27", hour: 9 })).toBe(3);
    expect((await onHome("acme", "acme")).words).toBe("3 opportunities for you");

    const road = ((await handles.sql(`SELECT run_id, message_id FROM sticks_tender_asks WHERE bot_id = $1 AND slug = 'road'`, [sticks.lead!.id])) as Array<{ run_id: string; message_id: string }>)[0]!;
    const before = Date.now();
    await answerTenderAsk(deps(), { spaceId: sticks.lead!.spaceId, runId: road.run_id, messageId: road.message_id, answeredByUserId: sticks.lead!.userId, answer: "decline" });
    expect(answers).toEqual([["hub", "road", "decline"]]);
    // The chat keeps when he answered, not only when the card came: that is where every phone puts the answer (Ray 2026-12-26).
    const chat = await rpc<{ messages: Array<{ id: string; createdAt: string; blocks: Array<{ kind: string; answer?: string; answeredAt?: string }> }> }>("hub", sticks.lead!.spaceId, "threads/messages", { botId: sticks.lead!.id });
    const card = chat.messages.find((m) => m.id === road.message_id)!;
    const answered = card.blocks.find((b) => b.kind === "ask")!;
    expect(answered.answer).toBe("decline");
    expect(Date.parse(answered.answeredAt!)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(answered.answeredAt!)).toBeGreaterThan(Date.parse(card.createdAt));
    expect(chat.messages.flatMap((m) => m.blocks).filter((b) => b.answeredAt)).toHaveLength(1);
    expect((await cards()).filter((c) => c.includes("road")).sort()).toEqual(["acme:road:null", "lead:road:decline"]);
    expect(started).toEqual([]);
  });

  it("a new chief takes over what the old one had open", async () => {
    await handles.sql(`UPDATE bots SET "archivedAt" = now() WHERE id = $1`, [sticks.acme!.id]);
    const now = new Date();
    sticks.next = { ...sticks.acme!, id: randomUUID() };
    await handles.sql(
      `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "createdAt", "updatedAt") VALUES ($1,$2,$3,'Sipho','Chief of Staff','You are Sipho.','#3E63DD',$4,$4)`,
      [sticks.next.id, sticks.next.spaceId, sticks.next.userId, now],
    );
    await ensureStickSetup(handles.sql, sticks.next, now, { SANDBOX_PROVIDER: "fake" });
    expect(await settleTenderAsks(deps())).toBe(3);
    expect((await cards()).filter((c) => !c.startsWith("lead"))).toEqual(["next:fence:null", "next:road:null", "next:seed-fund:null"]);
    expect(await onHome("acme", "next")).toEqual({ words: "3 opportunities for you", dot: true, waiting: true });
  });

  it("the home counts down as he answers, and the last one says what it is, also when a newer card is answered", async () => {
    const decline = async (slug: string) => {
      const [ask] = (await handles.sql(`SELECT run_id, message_id FROM sticks_tender_asks WHERE bot_id = $1 AND slug = $2`, [sticks.lead!.id, slug])) as Array<{ run_id: string; message_id: string }>;
      await answerTenderAsk(deps(), { spaceId: sticks.lead!.spaceId, runId: ask!.run_id, messageId: ask!.message_id, answeredByUserId: sticks.lead!.userId, answer: "decline" });
    };
    expect((await onHome("hub", "lead")).words).toBe("3 opportunities for you");
    await decline("seed-fund");
    expect((await onHome("hub", "lead")).words).toBe("2 opportunities for you");
    await decline("fence");
    expect(await onHome("hub", "lead")).toMatchObject({ words: expect.stringMatching(/^I found a tender .*bridge/), waiting: true });
    // What the Stick says after it keeps its place, though one still waits.
    await deps().postNote(sticks.lead!, "Your invoice was paid.");
    expect((await onHome("hub", "lead")).words).toBe("Your invoice was paid.");
  });

  it("an accepted tender's briefing is asked for in its owner's name, and only where one was accepted (Ray 2026-12-24)", async () => {
    expect(await giveBriefings(deps())).toBe(0);
    expect(forOwner).toEqual([]); // nothing accepted yet, in either business
    const [ask] = (await handles.sql(`SELECT run_id, message_id FROM sticks_tender_asks WHERE bot_id = $1 AND kind = 'tender' AND answer IS NULL`, [sticks.lead!.id])) as Array<{ run_id: string; message_id: string }>;
    await answerTenderAsk(deps(), { spaceId: sticks.lead!.spaceId, runId: ask!.run_id, messageId: ask!.message_id, answeredByUserId: sticks.lead!.userId, answer: "accept" });
    expect(await giveBriefings(deps())).toBe(1); // after the one the accept started
    const owner = await pulsarNameFor(handles.sql, sticks.lead!.id, sticks.lead!.userId);
    expect(owner).toBeTruthy();
    expect(forOwner).toEqual([[sticks.lead!.id, owner], [sticks.lead!.id, owner]]);
    expect((await onHome("hub", "lead")).words).toMatch(/^Reminder: the compulsory briefing for Bridge repairs is on Thu 14 Jan/);
  });

  it("an investor card is the lead's alone, goes when the owner switches it off, and his yes starts the lead once (Ray 2026-12-24)", async () => {
    const before = started.length;
    const need = { purpose: "A second line", amount: 4_000_000, field: "manufacturing", from_tenders: 0, from_grants: 0, from_loan: 1_500_000 };
    const equity = async () => (await cards()).filter((c) => c.includes("second-line"));
    // The senior chief of staff asks; the card is at the business's own chief.
    expect((await suggestEquity(deps(), sticks.senior!.id, need)).status).toBe("asked");
    expect(await equity()).toEqual(["lead:second-line:null"]);
    expect((await suggestEquity(deps(), sticks.lead!.id, need)).status).toBe("no");
    expect(await withdrawClosedEquity(deps())).toBe(0);
    investorsOpen = false;
    expect(await withdrawClosedEquity(deps())).toBe(1);
    expect(await equity()).toEqual([]);

    investorsOpen = true;
    expect((await suggestEquity(deps(), sticks.lead!.id, need)).status).toBe("asked");
    const [ask] = (await handles.sql(`SELECT run_id, message_id FROM sticks_tender_asks WHERE kind = 'equity'`, [])) as Array<{ run_id: string; message_id: string }>;
    await answerTenderAsk(deps(), { spaceId: sticks.lead!.spaceId, runId: ask!.run_id, messageId: ask!.message_id, answeredByUserId: sticks.lead!.userId, answer: "accept" });
    expect(await equity()).toEqual(["lead:second-line:accept"]);
    expect(started.slice(before)).toEqual([sticks.lead!.id]);
    // The hourly look for accepts whose project is missing leaves investors alone.
    const given = answers.length;
    await openEarlierProjects(deps());
    expect(answers.slice(given).filter(([, slug]) => slug === "second-line")).toEqual([]);
  });

  it("a recorded briefing starts its own business's chief, once, on a real database (Ray 2026-12-25)", async () => {
    const before = started.length;
    heard.push({ recording: "rec-1", slug: "bridge", title: "Bridge repairs", when: "2027-01-14 10:00", words: "Bring three references." });
    const [again] = heard;
    expect(await readBriefings(deps())).toBe(1);
    expect(started.slice(before)).toEqual([sticks.lead!.id]);
    heard.push(again!); // Pulsar missed the word that it was taken
    expect(await readBriefings(deps())).toBe(0);
    expect(heard).toEqual([]);
    expect(started).toHaveLength(before + 1);
  });

  it("plans what was accepted and never planned: once each, one at a look, never what was accepted just now (Ray 2026-12-26)", async () => {
    const before = started.length;
    expect(await planAccepted(deps())).toBe(0); // an older Pulsar
    unplanned = ["p1", "p2"].map((source) => ({ kind: "grant", source, name: `PROJ-${source}`, title: source }));
    expect(await planAccepted(deps())).toBe(0); // seen now for the first time: its own run may still be planning
    const hourLater = () => handles.sql(`UPDATE sticks_tender_planned SET seen_at = seen_at - interval '1 hour'`, []);
    await hourLater();
    expect(await planAccepted(deps())).toBe(1);
    expect(await planAccepted(deps())).toBe(1);
    await hourLater();
    expect(await planAccepted(deps())).toBe(0); // still no plan there, and still not asked twice
    expect(started.slice(before)).toEqual([sticks.lead!.id, sticks.lead!.id]);
    unplanned = undefined;
  });

  it("Market watch stands in the business, never in the hub team (Ray 2026-12-25: \"Market watch should be in sticks not hub\")", async () => {
    const pass = async () => ensureMarketWatchRoutines(handles.sql, await leadSticks(handles.sql), "Africa/Johannesburg", async () => {});
    const hub = sticks.senior!.spaceId;
    await pass();
    expect(await marketWatchId(handles.sql, sticks.lead!.spaceId)).toBeTruthy();
    expect(await marketWatchId(handles.sql, hub)).toBeUndefined();
    // One the hub team had from before: left as it is, and once archived it is not brought back.
    const old = await ensureMarketWatch(handles.sql, sticks.senior!);
    const archived = async () => ((await handles.sql(`SELECT "archivedAt" AS at FROM bots WHERE id = $1`, [old])) as Array<{ at: Date | null }>)[0]!.at;
    await pass();
    expect(await archived()).toBeNull();
    await handles.sql(`UPDATE bots SET "archivedAt" = now() WHERE id = $1`, [old]);
    await pass();
    expect(await archived()).not.toBeNull();
  });
  // Ray 2026-12-28: from the one Asks list he answers the tender asks of each business he owns. The app moves to that
  // business first (the tender's own page), so the answer comes from his sign-in there. A made-up person owns two
  // businesses: each chief's ask is his to answer from that business, and nobody else's, also not his own sign-in at
  // the other business, which is another person to the engine.
  it("an owner of two businesses answers each one's tender ask there; nobody else can", async () => {
    await registerTenant(handles.sql, { tenant: "two-a", site: "two-a.usesticks.com", company: "Two A", publicKey: publicRaw });
    await registerTenant(handles.sql, { tenant: "two-b", site: "two-b.usesticks.com", company: "Two B", publicKey: publicRaw });
    const ownerAtA = await signIn("two-a", "two-a.usesticks.com", "owner@two.test");
    const ownerAtB = await signIn("two-b", "two-b.usesticks.com", "owner@two.test");
    const staffAtB = await signIn("two-b", "two-b.usesticks.com", "staff@two.test");
    expect(ownerAtA).not.toBe(ownerAtB);
    const now = new Date();
    for (const [key, tenant, userId] of [["twoA", "two-a", ownerAtA], ["twoB", "two-b", ownerAtB]] as const) {
      const [space] = (await handles.sql(`SELECT space_id AS "spaceId" FROM sticks_tenants WHERE tenant = $1`, [tenant])) as Array<{ spaceId: string }>;
      sticks[key] = { id: randomUUID(), spaceId: space!.spaceId, userId };
      await handles.sql(
        `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "createdAt", "updatedAt") VALUES ($1,$2,$3,'Chief','Chief of Staff','You are Chief.','#3E63DD',$4,$4)`,
        [sticks[key]!.id, sticks[key]!.spaceId, userId, now],
      );
      await ensureStickSetup(handles.sql, sticks[key]!, now, { SANDBOX_PROVIDER: "fake" });
    }
    const atA = await oldCard("twoA", "two-road");
    const atB = await oldCard("twoB", "two-road");
    const answer = (where: string, ask: { runId: string; messageId: string }, by: string, a = "decline") =>
      answerTenderAsk(deps(), { spaceId: sticks[where]!.spaceId, runId: ask.runId, messageId: ask.messageId, answeredByUserId: by, answer: a });
    const state = async () =>
      ((await handles.sql(`SELECT bot_id, answer FROM sticks_tender_asks WHERE slug = 'two-road' ORDER BY bot_id`, [])) as Array<{ bot_id: string; answer: string | null }>)
        .map((r) => `${r.bot_id === sticks.twoA!.id ? "A" : "B"}:${r.answer}`).sort();

    // Somebody of B who isn't its owner, and the owner's sign-in at A: the card stays open.
    await answer("twoB", atB, staffAtB);
    await answer("twoB", atB, ownerAtA);
    expect(await state()).toEqual(["A:null", "B:null"]);
    // The owner, signed in at B, answers B's; A's stays his to answer at A.
    await answer("twoB", atB, ownerAtB);
    expect(await state()).toEqual(["A:null", "B:decline"]);
    await answer("twoA", atA, ownerAtA, "decline");
    expect(await state()).toEqual(["A:decline", "B:decline"]);
  });

  // Ray 2026-12-28: "Il need the app now as now il get flooded with tenders for one business". When a business's picks
  // are narrowed or cleared, its open tender asks that no longer fit leave the Asks list by themselves, never an answered
  // one and never another business's, and they come back if the picks fit them again while they are open.
  it("narrowed picks take the open asks that no longer fit off, at that business only, and widened ones bring them back", async () => {
    await registerTenant(handles.sql, { tenant: "pick-a", site: "pick-a.usesticks.com", company: "Pick A", publicKey: publicRaw });
    await registerTenant(handles.sql, { tenant: "pick-b", site: "pick-b.usesticks.com", company: "Pick B", publicKey: publicRaw });
    const now = new Date();
    for (const [key, tenant] of [["pickA", "pick-a"], ["pickB", "pick-b"]] as const) {
      const userId = await signIn(tenant, `${tenant}.usesticks.com`, `owner@${tenant}.test`);
      const [space] = (await handles.sql(`SELECT space_id AS "spaceId" FROM sticks_tenants WHERE tenant = $1`, [tenant])) as Array<{ spaceId: string }>;
      sticks[key] = { id: randomUUID(), spaceId: space!.spaceId, userId };
      await handles.sql(
        `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "createdAt", "updatedAt") VALUES ($1,$2,$3,'Chief','Chief of Staff','You are Chief.','#3E63DD',$4,$4)`,
        [sticks[key]!.id, sticks[key]!.spaceId, userId, now],
      );
      await ensureStickSetup(handles.sql, sticks[key]!, now, { SANDBOX_PROVIDER: "fake" });
    }
    await oldCard("pickA", "hall");
    await oldCard("pickA", "clean");
    await oldCard("pickA", "paid");
    await handles.sql(`UPDATE sticks_tender_asks SET answer = 'accept' WHERE bot_id = $1 AND slug = 'paid'`, [sticks.pickA!.id]);
    await oldCard("pickB", "clean");
    const mine = async () => (await cards()).filter((c) => c.startsWith("pick")).sort();
    const others = await (async () => (await cards()).filter((c) => !c.startsWith("pick")))();
    const taken = () => withdrawUnfitAsks(deps());

    // A Pulsar that doesn't know among: nothing changes anywhere.
    expect(await taken()).toEqual({ taken: 0, back: 0 });
    expect(await mine()).toEqual(["pickA:clean:null", "pickA:hall:null", "pickA:paid:accept", "pickB:clean:null"]);

    // A narrows to halls; B still looks for cleaning. Only A's open cleaning card goes; the accepted one stays.
    picksOf.set(sticks.pickA!.id, ["hall"]);
    picksOf.set(sticks.pickB!.id, ["hall", "clean"]);
    expect(await taken()).toEqual({ taken: 1, back: 0 });
    expect(await mine()).toEqual(["pickA:hall:null", "pickA:paid:accept", "pickB:clean:null"]);
    const chat = await rpc<{ messages: Array<{ blocks: Array<{ kind: string; text?: string }> }> }>("pick-a", sticks.pickA!.spaceId, "threads/messages", { botId: sticks.pickA!.id });
    expect(JSON.stringify(chat.messages)).not.toContain("clean");
    expect(await taken()).toEqual({ taken: 0, back: 0 });
    expect((await cards()).filter((c) => !c.startsWith("pick"))).toEqual(others);

    // Cleared, nothing fits: the hall goes too, never the accepted one.
    picksOf.set(sticks.pickA!.id, []);
    expect(await taken()).toEqual({ taken: 1, back: 0 });
    expect(await mine()).toEqual(["pickA:paid:accept", "pickB:clean:null"]);

    // Widened again while both are open: both come back, once, naming the business.
    picksOf.set(sticks.pickA!.id, ["hall", "clean"]);
    expect(await taken()).toEqual({ taken: 0, back: 2 });
    expect(await taken()).toEqual({ taken: 0, back: 0 });
    expect(await mine()).toEqual(["pickA:clean:null", "pickA:hall:null", "pickA:paid:accept", "pickB:clean:null"]);
    expect(await handles.sql(`SELECT 1 FROM sticks_tender_unfit`, [])).toEqual([]);
    expect((await cards()).filter((c) => !c.startsWith("pick"))).toEqual(others);
    for (const key of ["pickA", "pickB"]) picksOf.delete(sticks[key]!.id);
  });
});
