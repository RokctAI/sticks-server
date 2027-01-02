import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import { asSystem } from "../../../packages/db/src/database/row-security.ts";
import { createThreadMessage, type PrismaClient } from "../../../packages/db/src/index.ts";
import { saveAssignment } from "./assigned-people.js";
import { type EngineHandles, startEngine } from "./engine.js";
import { type ChatLine, eraseOldChats, type FeedbackBoard, KEEP_DAYS } from "./job-feedback.js";
import { openPulsarSession } from "./pulsar-session.js";
import { ROLE_END, ROLE_START } from "./role-training.js";
import { rolesIn } from "./run-examples.js";
import { ensureStickSetup } from "./stick-setup.js";
import { engineUserId, registerTenant, type Tenant } from "./tenants.js";

// "How did Naledi do?" (Ray 2026-12-26: "Yes, with both changes"), on a real Postgres through the calls the app makes: a Good
// sends no chat, nothing goes without a tap, staff are asked only once the owner says so, what is private is taken out, only
// what the person may read goes along, and a chat is erased after 30 days. Everybody and every number is made up.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const ENGINE_SECRET = "engine-secret-for-tests-" + "1117";
const AUTH_SECRET = "auth-secret-for-tests-" + "1117-1117-1117";
const PUBLIC_KEY = Buffer.alloc(32, 7).toString("base64");
const DAY = 86_400_000;
const CARD = "4111 1111 1111 1111";

describe("how a Stick did after a job, on a real database", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  const tenants: Record<string, Tenant> = {};
  let owner = "";
  let staff = "";
  let stranger = "";
  let seq = 0;

  const signIn = async (tenant: string, user: string, role: "owner" | "member" = "owner", guest = false) => {
    const t = tenants[tenant]!;
    return (
      await openPulsarSession(handles.sql, { user, role, tenant, guest }, AUTH_SECRET, new Date(), {
        orgId: t.orgId, spaceId: t.spaceId, userId: engineUserId(t, user), userPrefix: t.userPrefix, platform: t.platform,
      })
    ).bearer;
  };
  const post = async <T = Record<string, unknown>>(path: string, body: object, bearer: string) => {
    const res = await handles.app.request(`/internal/job-feedback/${path}`, {
      method: "POST", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json", origin: ORIGIN }, body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as T };
  };
  const ask = async (j: { bot: string; message: string }, bearer: string, thumb = false) => post<{ ask?: boolean }>("ask", { ...j, thumb }, bearer);
  const answer = (j: { bot: string; message: string }, what: string, bearer: string) => post<{ id: string | null; until: string | null; error?: string }>("answer", { ...j, answer: what }, bearer);
  const board = async (secret = ENGINE_SECRET) => {
    const res = await handles.app.request("/internal/job-feedback/board?days=7", { headers: { authorization: `Bearer ${secret}` } });
    return { status: res.status, body: (await res.json()) as FeedbackBoard };
  };
  const opened = async (id: string) => (await post<{ chat: { messages: ChatLine[]; line: string; role: string } }>("open", { id, by: "owner@hub.test" }, ENGINE_SECRET)).body.chat;
  const thumb = async (message: string, vote: number, bearer: string) =>
    (await handles.app.request("/internal/reply-feedback", {
      method: "POST", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json", origin: ORIGIN }, body: JSON.stringify({ message_id: message, vote }),
    })).status;
  const kept = async () => (await handles.sql(`SELECT * FROM sticks_job_feedback ORDER BY at`)) as Array<Record<string, unknown>>;

  const newStick = async (tenant = "acme", o: { instructions?: string; spawnKey?: string; maker?: string } = {}) => {
    const t = tenants[tenant]!;
    const [id, userId] = [randomUUID(), engineUserId(t, o.maker ?? "ann@acme.co")];
    await handles.sql(
      `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, "spawnKey", color, "createdAt", "updatedAt") VALUES ($1, $2, $3, 'Naledi', 'Works', $4, $5, '#A97EFE', now(), now())`,
      [id, t.spaceId, userId, o.instructions ?? "", o.spawnKey ?? null],
    );
    await ensureStickSetup(handles.sql, { id, spaceId: t.spaceId, userId });
    return id;
  };
  /** A job a person gave and the Stick finished, stored the way upstream stores it; answers the reply's own id, as the app has it. */
  const job = async (o: { bot?: string; by?: string; says?: string; reply?: string; tools?: boolean; status?: string; trigger?: string; daysAgo?: number } = {}) => {
    const bot = o.bot ?? (await newStick());
    const thread = await prisma.thread.findFirstOrThrow({ where: { botId: bot } });
    const userId = engineUserId(tenants.acme!, o.by ?? "ann@acme.co");
    const ids = { spaceId: thread.spaceId, userId, botId: bot, threadId: thread.id };
    const at = new Date(Date.now() - (o.daysAgo ?? 0) * DAY - 60_000);
    const asked = await createThreadMessage(prisma, { threadId: thread.id, role: "user", authorUserId: userId, blocks: [{ kind: "text", text: o.says ?? "Remind everyone who still owes us" }] as never });
    const task = await prisma.task.create({ data: { ...ids, prompt: "A job.", status: "completed" } });
    const run = await prisma.run.create({ data: { ...ids, taskId: task.id, trigger: o.trigger ?? "user", status: o.status ?? "completed", startedAt: at, completedAt: at } });
    const blocks = [...(o.tools === false ? [] : [{ kind: "steps", steps: [{ label: "Looked up the invoices", count: 1 }] }]), { kind: "text", text: o.reply ?? "Done. Three customers got a reminder." }];
    const reply = await createThreadMessage(prisma, { threadId: thread.id, role: "bot", botId: bot, runId: run.id, blocks: blocks as never });
    await handles.sql(`UPDATE messages SET "createdAt" = $2 WHERE id = ANY($1::text[])`, [[asked.id, reply.id], at]);
    await prisma.event.create({ data: { ...ids, userId: undefined, seq: 10_000 + (seq += 1), type: "thread.message.created", payload: { messageId: reply.id, role: "bot", blocks }, runId: run.id } as never });
    return { bot, message: reply.id };
  };

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-feedback-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-feedback-data-"));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString(), STICKS_ENGINE_URL: "https://engine.example.com" },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN, authSecret: AUTH_SECRET },
    });
    prisma = asSystem(handles.prisma);
    for (const tenant of ["acme", "globex"]) {
      tenants[tenant] = await registerTenant(handles.sql, { tenant, site: `${tenant}.usesticks.com`, company: tenant, publicKey: PUBLIC_KEY });
    }
    [owner, staff, stranger] = [await signIn("acme", "ann@acme.co"), await signIn("acme", "sipho@acme.co", "member"), await signIn("globex", "zola@globex.co")];
  }, 600_000);

  afterAll(async () => {
    await handles?.stop();
    await pg?.stop();
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  /** Everybody's week starts again, and nothing was sent yet. The first call makes the tables. */
  beforeEach(async () => {
    await eraseOldChats(handles.sql);
    for (const t of ["", "_asks", "_staff", "_opened"]) await handles.sql(`DELETE FROM sticks_job_feedback${t}`);
  });

  it("nothing goes without a tap, and a Good sends no chat: only its time and the role are kept", async () => {
    const j = await job();
    expect(await ask(j, owner)).toEqual({ status: 200, body: { ask: true } });
    expect(await kept()).toEqual([]);
    expect(await answer(j, "good", owner)).toEqual({ status: 200, body: { id: null, until: null } });
    const [row, ...more] = await kept();
    expect(more).toEqual([]);
    expect(row).toEqual({ id: expect.any(String), at: expect.any(Date), role: "Other", good: true, bot_id: null, user_id: null, message_id: null, chat: null, line: null, skills: null, model: null, help_state: null, help_at: null, help_done_at: null, help_kind: null, help_told: null, help_micros: null });
    expect((await board()).body).toMatchObject({ good: 1, not_good: 0, unread: 0, rows: [] });
    // A second tap, or the same card on another phone, counts nothing more.
    expect((await answer(j, "good", owner)).status).toBe(409);
    expect((await answer(j, "not_good", owner)).status).toBe(409);
    expect(await kept()).toHaveLength(1);
    // It is the thumb on that answer too.
    expect(await handles.sql(`SELECT vote FROM sticks_reply_feedback f JOIN events e ON e.id = f.event_id WHERE e.payload->>'messageId' = $1`, [j.message])).toEqual([{ vote: 1 }]);
  });

  it("closed sends nothing, and the card stays away for the week", async () => {
    const j = await job();
    expect((await ask(j, owner)).body.ask).toBe(true);
    expect((await answer(j, "closed", owner)).body).toEqual({ id: null, until: null });
    expect(await kept()).toEqual([]);
    expect((await ask(j, owner)).body.ask).toBe(false);
  });

  it("Not good sends the chat with what is private taken out, encrypted, and the person's own line", async () => {
    const bot = await newStick();
    await job({ bot, says: `Pay with card ${CARD}, the password is Sunny!2026 and the OTP is 482913`, reply: "I can't take card numbers.\n![slip](https://files.test/x?sig=abc)" });
    const thread = await prisma.thread.findFirstOrThrow({ where: { botId: bot } });
    const file = { kind: "file", artifactId: randomUUID(), mimeType: "application/pdf", name: "payslip-of-somebody.pdf", size: 10 };
    const password = { kind: "ask", text: "The login for the bank", input: "secret", status: "answered", answer: "geheim-woord" };
    await createThreadMessage(prisma, { threadId: thread.id, role: "user", authorUserId: engineUserId(tenants.acme!, "ann@acme.co"), blocks: [file, { kind: "text", text: "Read this. Her ID is 900101 5800 083" }] as never });
    await createThreadMessage(prisma, { threadId: thread.id, role: "bot", botId: bot, blocks: [password] as never });
    const j = await job({ bot, says: "Remind Dube Transport" });
    expect((await ask(j, owner)).body.ask).toBe(true);
    const sent = await answer(j, "not_good", owner);
    expect(sent.status).toBe(200);
    expect(new Date(sent.body.until!).getTime()).toBeGreaterThan(Date.now() + (KEEP_DAYS - 1) * DAY);
    expect((await post("line", { id: sent.body.id, line: `Dube paid last week, account number 6204417` }, owner)).status).toBe(200);
    const stored = JSON.stringify(await kept());
    for (const word of ["Dube", "Remind", "invoices"]) expect(stored).not.toContain(word);
    const chat = await opened(sent.body.id!);
    const words = chat.messages.map((m) => m.text).join("\n");
    for (const secret of [CARD, "Sunny", "482913", "5800", "payslip", "geheim", "sig=abc"]) expect(words).not.toContain(secret);
    expect(words).toContain("Pay with card [number taken out]");
    expect(words).toContain("[a file]");
    expect(words).toContain("(Looked up the invoices)");
    expect(chat.messages.at(-2)).toMatchObject({ who: "person", text: "Remind Dube Transport" });
    expect(chat.messages.at(-1)).toMatchObject({ who: "stick" });
    expect(chat.line).toBe("Dube paid last week, account number [number taken out]");
    expect((await board()).body).toMatchObject({ good: 0, not_good: 1, unread: 0, rows: [{ role: "Other", line: chat.line, opened: true }] });
  });

  it("at most once a week for a person, over all their Sticks and businesses", async () => {
    const [first, second] = [await job(), await job()];
    expect((await ask(first, owner)).body.ask).toBe(true);
    // The same card may still stand, also on the other phone; another Stick's doesn't come beside it.
    expect((await ask(first, owner)).body.ask).toBe(true);
    expect((await ask(second, owner)).body.ask).toBe(false);
    await answer(first, "good", owner);
    await handles.sql(`UPDATE sticks_job_feedback_asks SET shown_at = shown_at - interval '6 days'`);
    expect((await ask(second, owner)).body.ask).toBe(false);
    await handles.sql(`UPDATE sticks_job_feedback_asks SET shown_at = shown_at - interval '25 hours'`);
    expect((await ask(second, owner)).body.ask).toBe(true);
    // Two phones at the same moment: one card.
    await handles.sql(`DELETE FROM sticks_job_feedback_asks`);
    const both = await Promise.all([ask(await job(), owner), ask(await job(), owner)]);
    expect(both.filter((r) => r.body.ask)).toHaveLength(1);
  });

  it("only under a finished job that this person gave", async () => {
    for (const o of [{ tools: false }, { status: "failed" }, { status: "running" }, { trigger: "routine" }, { by: "sipho@acme.co" }]) {
      expect((await ask(await job(o), owner)).body.ask, JSON.stringify(o)).toBe(false);
    }
    const j = await job();
    expect((await ask({ ...j, bot: await newStick() }, owner)).body.ask).toBe(false); // another Stick's message
    expect(await thumb(j.message, 1, owner)).toBe(200); // it has a thumb already
    expect((await ask(j, owner)).body.ask).toBe(false);
  });

  it("never about pay, health or a complaint, never by a Stick for HR, and never in a lesson or the sign-up talk", async () => {
    for (const says of ["Write to Sipho about his salary", "Thandi is sick, tell the team", "A customer complained about the bread"]) {
      const j = await job({ says });
      expect((await ask(j, owner)).body.ask, says).toBe(false);
      await thumb(j.message, -1, owner);
      expect((await ask(j, owner, true)).body.ask, says).toBe(false);
      expect((await answer(j, "send", owner)).status, says).toBe(409);
    }
    // Said earlier in the same chat, it still counts.
    const bot = await newStick();
    await job({ bot, says: "Her payslip is wrong", daysAgo: 2 });
    expect((await ask(await job({ bot }), owner)).body.ask).toBe(false);
    for (const spawnKey of [`lesson-host:${randomUUID()}`, `sticks-onboarding:${randomUUID()}`]) {
      expect((await ask(await job({ bot: await newStick("acme", { spawnKey }) }), owner)).body.ask, spawnKey).toBe(false);
    }
    const hr = `${ROLE_START}\nYour role: HR User.\nYou look after the team.\n${ROLE_END}`;
    expect(rolesIn(hr)).toEqual(["HR User"]);
    expect((await ask(await job({ bot: await newStick("acme", { instructions: hr }) }), owner)).body.ask).toBe(false);
    expect(await kept()).toEqual([]);
  });

  it("staff are asked only once the owner has switched it on, and only the owner has the switch", async () => {
    const bot = await newStick();
    await saveAssignment(handles.sql, tenants.acme!.spaceId, bot, { person: "sipho@acme.co", person_name: "Sipho", kind: "junior" });
    const j = await job({ bot, by: "sipho@acme.co" });
    const look = async (bearer: string) => {
      const res = await handles.app.request("/internal/job-feedback/staff", { headers: { authorization: `Bearer ${bearer}` } });
      return res.json();
    };
    expect(await look(owner)).toEqual({ available: true, on: false }); // off at first
    expect(await look(staff)).toEqual({ available: false, on: false });
    expect(await ask(j, staff)).toEqual({ status: 200, body: { ask: false } });
    expect(await thumb(j.message, -1, staff)).toBe(200);
    expect((await ask(j, staff, true)).body.ask).toBe(false);
    expect((await answer(j, "send", staff)).status).toBe(409);
    expect((await post("staff", { on: true }, staff)).status).toBe(403);
    expect((await post("staff", { on: "yes" }, owner)).status).toBe(400);
    expect((await post("staff", { on: true }, owner)).body).toEqual({ available: true, on: true });
    expect(await look(stranger)).toEqual({ available: true, on: false }); // another business keeps its own
    const next = await job({ bot, by: "sipho@acme.co" });
    expect((await ask(next, staff)).body.ask).toBe(true);
    // Switched off while the card stood there: the tap sends nothing any more.
    expect((await post("staff", { on: false }, owner)).body).toEqual({ available: true, on: false });
    expect((await answer(next, "not_good", staff)).status).toBe(409);
    expect(await kept()).toEqual([]);
  });

  it("a thumbs-down alone sends nothing; the card it opens sends the chat once and takes no turn of the week", async () => {
    const j = await job();
    expect((await answer(j, "send", owner)).status).toBe(409); // no thumb, no card
    expect(await thumb(j.message, -1, owner)).toBe(200);
    expect(await kept()).toEqual([]);
    expect((await ask(j, owner, true)).body.ask).toBe(true);
    const sent = await answer(j, "send", owner);
    expect(sent.body.id).toEqual(expect.any(String));
    expect((await ask(j, owner, true)).body.ask).toBe(false);
    expect((await answer(j, "send", owner)).status).toBe(409);
    expect(await kept()).toHaveLength(1);
    expect((await ask(await job(), owner)).body.ask).toBe(true);
  });

  it("sends only what the person who tapped may read, and nobody else's app gets in", async () => {
    const bot = await newStick();
    const thread = await prisma.thread.findFirstOrThrow({ where: { botId: bot } });
    const sipho = engineUserId(tenants.acme!, "sipho@acme.co");
    // A card meant for somebody else in the same chat, which upstream shows to them alone.
    await createThreadMessage(prisma, { threadId: thread.id, role: "bot", botId: bot, blocks: [{ kind: "app_connect", requestedByUserId: sipho, provider: "gmail", name: "Gmail", description: "", logo: null, status: "pending" }, { kind: "text", text: "Only for Sipho" }] as never });
    await createThreadMessage(prisma, { threadId: thread.id, role: "user", authorUserId: sipho, blocks: [{ kind: "text", text: "Sipho asks about the van" }] as never });
    const j = await job({ bot });
    for (const bearer of [stranger, "nobody", await signIn("acme", "guest@acme.co", "member", true)]) {
      for (const [path, body] of [["ask", { ...j }], ["answer", { ...j, answer: "not_good" }]] as const) expect((await post(path, body, bearer)).status).toBe(401);
    }
    expect((await post("staff", { on: true }, "nobody")).status).toBe(401);
    await ask(j, owner);
    const sent = (await answer(j, "not_good", owner)).body.id!;
    const { messages } = await opened(sent);
    expect(messages.map((m) => [m.who, m.text])).toEqual([
      ["other", "Sipho asks about the van"], ["person", "Remind everyone who still owes us"], ["stick", "(Looked up the invoices)\nDone. Three customers got a reminder."],
    ]);
    // Only who sent it adds a line or takes it back.
    expect((await post("line", { id: sent, line: "x" }, stranger)).status).toBe(404);
    expect((await post("take-back", { id: sent }, stranger)).status).toBe(404);
    expect((await post("take-back", { id: sent }, staff)).status).toBe(404);
    // What came in is read with the engine's secret alone.
    for (const bearer of [owner, staff, "nobody"]) {
      expect((await board(bearer)).status).toBe(401);
      expect((await post("open", { id: sent, by: "me" }, bearer)).status).toBe(401);
    }
  });

  it("goes back seven days, and not to what was said after the job", async () => {
    const bot = await newStick();
    await job({ bot, says: "An old question", daysAgo: 9 });
    await job({ bot, says: "A question of last week", daysAgo: 5 });
    const j = await job({ bot, says: "The question" });
    await job({ bot, says: "A later one" });
    await ask(j, owner);
    const { messages } = await opened((await answer(j, "not_good", owner)).body.id!);
    expect(messages.filter((m) => m.who === "person").map((m) => m.text)).toEqual(["A question of last week", "The question"]);
  });

  it("taken back, the chat is gone at once and only the count stays", async () => {
    const j = await job();
    await ask(j, owner);
    const id = (await answer(j, "not_good", owner)).body.id!;
    expect((await post("take-back", { id }, owner)).status).toBe(200);
    expect(await kept()).toEqual([expect.objectContaining({ id, good: false, chat: null, line: null, bot_id: null, user_id: null, message_id: null })]);
    expect((await post("open", { id, by: "owner@hub.test" }, ENGINE_SECRET)).status).toBe(404);
    expect((await post("line", { id, line: "x" }, owner)).status).toBe(404);
    expect((await board()).body).toMatchObject({ not_good: 1, unread: 0, rows: [] });
  });

  it("after 30 days the chat and the line are erased and the counts stay, also when an earlier look stopped halfway", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      await handles.sql(`DELETE FROM sticks_job_feedback_asks`);
      const j = await job();
      await ask(j, owner);
      ids.push((await answer(j, "not_good", owner)).body.id!);
      await post("line", { id: ids[i], line: "It left out the closing date" }, owner);
    }
    const old = (days: number) => new Date(Date.now() - days * DAY);
    await handles.sql(`UPDATE sticks_job_feedback SET at = $2 WHERE id = ANY($1::text[])`, [ids.slice(0, 2), old(KEEP_DAYS)]);
    await handles.sql(`UPDATE sticks_job_feedback SET at = $2 WHERE id = $1`, [ids[2], old(KEEP_DAYS - 1)]);
    // A look that broke off: nothing of it stands, and nothing is half erased.
    const broken = (async (text: string, values?: unknown[]) => {
      if (text.startsWith("UPDATE sticks_job_feedback")) throw new Error("connection lost");
      return handles.sql(text, values);
    }) as typeof handles.sql;
    await expect(eraseOldChats(broken)).rejects.toThrow("connection lost");
    expect((await kept()).filter((r) => r.chat)).toHaveLength(3);
    await eraseOldChats(handles.sql);
    const after = await kept();
    expect(after.filter((r) => r.chat).map((r) => r.id)).toEqual([ids[2]]);
    expect(after.filter((r) => !r.chat)).toEqual([0, 1].map(() => expect.objectContaining({ role: "Other", good: false, line: null, user_id: null, bot_id: null, message_id: null })));
    // Read before the hourly look has come by, a chat that is too old is gone all the same.
    await handles.sql(`UPDATE sticks_job_feedback SET at = $2 WHERE id = $1`, [ids[2], old(KEEP_DAYS)]);
    expect((await post("open", { id: ids[2], by: "owner@hub.test" }, ENGINE_SECRET)).status).toBe(404);
    expect((await board()).body.rows).toEqual([]);
  });

  it("every opening is written down, and the list names nobody", async () => {
    const j = await job();
    await ask(j, owner);
    const id = (await answer(j, "not_good", owner)).body.id!;
    expect((await board()).body).toMatchObject({ unread: 1, rows: [{ id, opened: false }] });
    expect(JSON.stringify((await board()).body)).not.toMatch(/ann|acme|Naledi/i);
    expect((await post("open", { id }, ENGINE_SECRET)).status).toBe(400); // nobody opens one without a name
    await opened(id);
    expect(await handles.sql(`SELECT feedback_id, by_person FROM sticks_job_feedback_opened`)).toEqual([{ feedback_id: id, by_person: "owner@hub.test" }]);
    expect((await board()).body).toMatchObject({ unread: 0, rows: [{ id, opened: true }] });
  });

  it("a deleted account takes along what it sent", async () => {
    const leaver = await signIn("acme", "cleo@acme.co");
    const j = await job({ bot: await newStick("acme", { maker: "cleo@acme.co" }), by: "cleo@acme.co" });
    await ask(j, leaver);
    expect((await answer(j, "not_good", leaver)).status).toBe(200);
    const res = await handles.app.request("/internal/users/delete", {
      method: "POST", headers: { authorization: `Bearer ${ENGINE_SECRET}`, "content-type": "application/json" }, body: JSON.stringify({ site: "acme.usesticks.com", user: "cleo@acme.co" }),
    });
    expect(res.status).toBe(200);
    expect(await kept()).toEqual([expect.objectContaining({ good: false, chat: null, user_id: null })]);
  });

  it("the thumbs under a reply count when the app names the message it shows", async () => {
    const j = await job();
    expect(await thumb(j.message, -1, owner)).toBe(200);
    expect(await thumb(j.message, 1, owner)).toBe(200);
    expect(await handles.sql(`SELECT f.vote FROM sticks_reply_feedback f JOIN events e ON e.id = f.event_id WHERE e.payload->>'messageId' = $1`, [j.message])).toEqual([{ vote: 1 }]);
    const wrong = await handles.app.request("/internal/wrong-marks", {
      method: "POST", headers: { authorization: `Bearer ${owner}`, "content-type": "application/json", origin: ORIGIN }, body: JSON.stringify({ message_id: j.message }),
    });
    expect(((await wrong.json()) as { handoff: { wrongInChat: number } }).handoff.wrongInChat).toBe(1);
  });
});
