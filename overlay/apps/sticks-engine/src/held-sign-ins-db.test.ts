import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { privateKeyFromRawBase64, signEnvelope } from "@rokct/hub-token";
import { type DisposablePostgres, startPostgres } from "../../../packages/testkit/src/cli/postgres.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";
import { asSystem } from "../../../packages/db/src/database/row-security.ts";
import { type EngineHandles, startEngine } from "./engine.js";
import { heldRefused, MAY_ANSWER } from "./held-sign-ins.js";
import { PERSON_GATEWAY_PATH } from "./person-gateway.js";
import { setTenantPulsar } from "./pulsar-link.js";
import { pulsarFront, SIGN_IN_PATH } from "./pulsar-front.js";
import type { NodeEnv } from "./serve.js";
import { registerTenant } from "./tenants.js";

// Agent queue item 490, on a real Postgres and through the front door: while a Stick uses somebody's computer, and until they
// say yes from another device, answers and changes count from that device.
const ORIGIN = "http://127.0.0.1:5173";
// Fixtures, not credentials.
const ENGINE_SECRET = "engine-secret-for-tests-" + "0490";
const AUTH_SECRET = "auth-secret-for-tests-" + "0490-0490-0490";
const pair = generateKeyPairSync("ed25519");
const privateRaw = (pair.privateKey.export({ format: "der", type: "pkcs8" }) as Buffer).subarray(-32).toString("base64");
const publicRaw = (pair.publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("base64");
const USER = "acme/owner@example.com";

describe("answers count on the phone while a Stick uses the computer", () => {
  let pg: DisposablePostgres;
  let secrets: string;
  let dataDir: string;
  let handles: EngineHandles;
  let prisma: PrismaClient;
  let pulsar: Server;
  let nonce = 0;
  let bot: { id: string; spaceId: string };
  let thread: string;
  /** What Pulsar was asked, and what it answers. */
  let asked: Array<{ path: string; login?: string; stick?: string }> = [];
  let answers: Record<string, unknown> = {};

  const front = () =>
    pulsarFront(handles.app, { query: handles.sql, authSecret: AUTH_SECRET, publicKey: () => undefined, sender: { kind: "site", id: "" }, tenant: "", env: {} });
  const signIn = async (signedIn: Record<string, unknown> = {}, user = "owner@example.com") => {
    const now = Math.floor(Date.now() / 1000);
    const envelope = signEnvelope({ tenant: "acme", user, role: "Sticks Owner", exp: now + 300, ...signedIn } as never, {
      privateKey: privateKeyFromRawBase64(privateRaw), sender: { kind: "site", id: "acme.usesticks.com" }, nowSeconds: now, nonce: `h${(nonce += 1)}`,
    });
    const authorization = `Bearer ${Buffer.from(JSON.stringify(envelope)).toString("base64url")}`;
    const res = await front().fetch(new Request(`http://engine${SIGN_IN_PATH}`, { method: "POST", headers: { authorization } }), {} as NodeEnv);
    expect(res.status).toBe(200);
    return ((await res.json()) as { token: string }).token;
  };
  const post = async (bearer: string, path: string, body: unknown, more: Record<string, string> = {}) => {
    const res = await front().fetch(new Request(`http://engine${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${bearer}`, ...more }, body: JSON.stringify(body) }), {} as NodeEnv);
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, any> };
  };
  const rpc = (bearer: string, call: string, input: unknown = {}) => post(bearer, `/rpc/${call}`, { json: input });
  const allow = (bearer: string, device = "pc-1") => post(bearer, "/internal/owner-computer/allow", { stick_id: bot.id, device });
  const stop = (bearer: string) => post(bearer, "/internal/owner-computer/revoke", { stick_id: bot.id });
  /** The Stick does something on the computer; the app's side answers it. */
  const act = async (bearer: string, action: Record<string, unknown>) => {
    const done = post(ENGINE_SECRET, "/internal/owner-computer/act", { stick_id: bot.id, ...action });
    const res = await front().fetch(new Request(`http://engine/internal/owner-computer/next?stick=${bot.id}&device=pc-1`, { headers: { authorization: `Bearer ${bearer}` } }), {} as NodeEnv);
    const { action: next } = (await res.json()) as { action: { id: string } };
    expect((await post(bearer, "/internal/owner-computer/result", { stick_id: bot.id, device: "pc-1", action_id: next.id, result: { ok: true } })).status).toBe(200);
    expect((await done).status).toBe(200);
  };
  /** A card of the Stick's that waits for its person. */
  const card = async () => {
    const task = await prisma.task.create({ data: { spaceId: bot.spaceId, userId: USER, botId: bot.id, threadId: thread, prompt: "A job.", status: "waiting_input" } });
    const run = await prisma.run.create({ data: { spaceId: bot.spaceId, userId: USER, botId: bot.id, threadId: thread, taskId: task.id, status: "waiting_input", trigger: "user" } });
    const t = await prisma.thread.update({ where: { id: thread }, data: { nextMessageSeq: { increment: 1 } } });
    const blocks = [{ kind: "ask", text: "Pay the supplier R4 000?", status: "pending", actions: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] }];
    const message = await prisma.message.create({ data: { threadId: thread, runId: run.id, botId: bot.id, seq: t.nextMessageSeq - 1, role: "bot", blocks: blocks as never } });
    return { runId: run.id, messageId: message.id };
  };
  const open = async (c: { runId: string }) => (await prisma.run.findUniqueOrThrow({ where: { id: c.runId } })).status === "waiting_input";
  const answer = (bearer: string, c: { runId: string; messageId: string }, word = "yes") => rpc(bearer, "threads/answer", { botId: bot.id, ...c, answer: word });
  const use = async () => ((await handles.sql(`SELECT * FROM sticks_computer_use`)) as Array<{ run_id: string | null; message_id: string | null; pressed: boolean; ended_at: Date | null }>)[0];
  /** The card in which the Stick asks whether the computer may answer again. */
  const doneCard = async () => {
    await expect.poll(async () => (await use())?.message_id, { timeout: 10_000 }).toBeTruthy();
    const u = (await use())!;
    return { runId: u.run_id!, messageId: u.message_id! };
  };

  beforeAll(async () => {
    pg = await startPostgres();
    const uri = new URL(pg.getConnectionUri());
    const password = decodeURIComponent(uri.password);
    uri.password = "";
    secrets = await mkdtemp(join(tmpdir(), "sticks-held-secrets-"));
    await writeFile(join(secrets, "db_password"), password);
    await writeFile(join(secrets, "content_key"), randomBytes(32).toString("base64"));
    await writeFile(join(secrets, "engine_secret"), ENGINE_SECRET);
    dataDir = await mkdtemp(join(tmpdir(), "sticks-held-data-"));
    pulsar = createServer((req, res) => {
      let text = "";
      req.on("data", (c) => (text += c));
      req.on("end", () => {
        const path = req.url ?? "";
        if (path.startsWith("/sign-ins/")) asked.push({ path, ...JSON.parse(text) });
        const said = answers[path];
        res.writeHead(said === undefined ? 500 : 200, { "content-type": "application/json" }).end(JSON.stringify(said ?? {}));
      });
    });
    await new Promise<void>((r) => pulsar.listen(0, "127.0.0.1", r));
    handles = await startEngine({
      env: { STICKS_DATABASE_URL: uri.toString() },
      secretsDir: secrets,
      overrides: { dataDir, sandboxProvider: "fake", agentRuntime: "scripted", signupsEnabled: "true", webOrigin: ORIGIN, authUrl: ORIGIN, authSecret: AUTH_SECRET },
    });
    prisma = asSystem(handles.prisma);
    await registerTenant(handles.sql, { tenant: "acme", site: "acme.usesticks.com", company: "Acme", publicKey: publicRaw });
    await setTenantPulsar(handles.sql, "acme", `http://127.0.0.1:${(pulsar.address() as AddressInfo).port}`);
    await signIn();
    const [t] = (await handles.sql(`SELECT space_id FROM sticks_tenants WHERE tenant = 'acme'`)) as Array<{ space_id: string }>;
    bot = await prisma.bot.create({ data: { spaceId: t!.space_id, userId: USER, name: "Naledi", description: "Sales", instructions: "", color: "#3E63DD" } as never });
    thread = (await prisma.thread.create({ data: { spaceId: bot.spaceId, botId: bot.id, userId: USER } })).id;
  }, 600_000);

  beforeEach(async () => {
    for (const table of ["sticks_computer_use", "sticks_held_sign_in"]) await handles.sql(`DELETE FROM ${table}`);
    asked = [];
    answers = { "/sign-ins/hold": { ok: true, logins: ["in_pc", "in_browser"] }, "/sign-ins/stopped": { ok: true, found: true }, "/sign-ins/end": { ok: true, logins: ["in_pc", "in_browser"] } };
  });

  afterAll(async () => {
    heldRefused.told = undefined;
    await handles?.stop();
    await new Promise((r) => pulsar.close(r));
    await pg?.stop();
    await rm(secrets, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  it("only reads from the moment the Stick starts until a yes from another device", async () => {
    const [pc, browser, phone] = [await signIn({ login: "in_pc" }), await signIn({ login: "in_browser" }), await signIn({ login: "in_phone" })];
    const pay = await card();
    expect(await allow(pc)).toMatchObject({ status: 200, body: { in_use: true, device: "pc-1" } });
    expect(asked).toEqual([{ path: "/sign-ins/hold", login: "in_pc", stick: "Naledi" }]);
    // The app and the browser on that computer, by every way to say yes.
    for (const there of [pc, browser]) {
      const said = await answer(there, pay);
      expect(said).toMatchObject({ status: 423, body: { json: { status: 423, message: "Naledi is using your computer, so answer on your phone." } } });
      expect((await post(there, "/internal/waiting/answer", { ...pay, answer: "yes" })).status).toBe(423);
      for (const call of ["autoReview/set", "approvalRules/set", "bots/update", "vault/put", "vault/reveal", "routines/create", "bots/create", "export/accountToken", "mcp/oauth/begin"]) {
        expect((await rpc(there, call)).status, call).toBe(423);
      }
      for (const path of ["/internal/limits/mine", "/internal/approval-rules/words", "/internal/operator/mine", "/internal/credits/top_up"]) expect((await post(there, path, {})).status, path).toBe(423);
    }
    // ... nor by sending it beside another sign-in, or in the cookie.
    expect((await rpc(phone, "bots/list")).status).toBe(200);
    const res = await post(phone, "/rpc/threads/answer", { json: { botId: bot.id, ...pay, answer: "yes" } }, { cookie: `better-auth.session_token=${pc}` });
    expect(res.status).toBe(423);
    // What is typed in the chat settles nothing either.
    expect((await rpc(pc, "threads/send", { botId: bot.id, text: "Yes" })).status).toBe(200);
    expect(await open(pay)).toBe(true);
    // The person still sees everything there and can go on talking.
    for (const [call, input] of [["bots/list", {}], ["threads/get", { botId: bot.id }], ["me", {}]] as const) expect((await rpc(pc, call, input)).status, call).toBe(200);
    expect([401, 423]).not.toContain((await post(pc, PERSON_GATEWAY_PATH, { cmd: "api.x" }, { "x-pulsar-token": "t" })).status); // Pulsar judges it
    const home = async (bearer: string) => (await (await front().fetch(new Request("http://engine/internal/home", { headers: { authorization: `Bearer ${bearer}` } }), {} as NodeEnv)).json()) as { answer_elsewhere?: string };
    expect((await home(browser)).answer_elsewhere).toBe("Naledi is using your computer, so answer on your phone.");
    expect(await home(phone)).not.toHaveProperty("answer_elsewhere");
    // The phone answers as ever.
    expect((await answer(phone, pay)).status).toBe(200);
    expect(await open(pay)).toBe(false);

    await act(pc, { action: "click", x: 1, y: 2 });
    expect((await stop(pc)).body).toEqual({ in_use: false });
    const done = await doneCard();
    const block = ((await prisma.message.findUniqueOrThrow({ where: { id: done.messageId } })).blocks as Array<Record<string, unknown>>)[0];
    expect(block).toMatchObject({ text: "I'm done on your computer. May it answer for you again?", status: "pending", actions: [MAY_ANSWER] });
    expect(asked.map((a) => a.path)).toEqual(["/sign-ins/hold", "/sign-ins/stopped"]);
    // Stop alone gives nothing back; the computer lets no Stick in again and doesn't answer this card.
    const next = await card();
    expect((await answer(pc, next)).body.json.message).toBe("Naledi used your computer. Say yes in Naledi's chat on your phone first.");
    expect((await allow(pc)).status).toBe(423);
    expect((await answer(pc, done, MAY_ANSWER.id)).status).toBe(423);
    expect((await rpc(phone, "threads/send", { botId: bot.id, text: "yes" })).status).toBe(200);
    expect(await open(done) && (await open(next))).toBe(true);
    // The yes, on the phone.
    expect((await answer(phone, done, MAY_ANSWER.id)).status).toBe(200);
    expect(asked.at(-1)).toEqual({ path: "/sign-ins/end", login: "in_pc" });
    expect(await open(done)).toBe(false);
    for (const bearer of [pc, browser]) {
      const c = await card();
      expect((await answer(bearer, c)).status).toBe(200);
    }
  }, 120_000);

  it("asks nothing when the Stick only looked", async () => {
    const pc = await signIn({ login: "in_pc" });
    answers["/sign-ins/hold"] = { ok: true, logins: ["in_pc"], phone: false }; // signed in on no phone
    await allow(pc);
    expect((await answer(pc, await card())).body.json.message).toContain("Press Stop, then sign out and sign in again.");
    await act(pc, { action: "screenshot" });
    await stop(pc);
    await expect.poll(async () => asked.at(-1)?.path, { timeout: 10_000 }).toBe("/sign-ins/end");
    await expect.poll(use, { timeout: 10_000 }).toBeUndefined();
    expect((await answer(pc, await card())).status).toBe(200);
  }, 60_000);

  it("doesn't let the Stick in when its person's sign-ins can't be held", async () => {
    const pc = await signIn({ login: "in_pc" });
    delete answers["/sign-ins/hold"];
    expect((await allow(pc)).status).toBe(503);
    answers["/sign-ins/hold"] = { ok: false, reason: "unknown_sign_in" };
    expect((await allow(pc)).status).toBe(401);
    expect((await allow(await signIn())).status).toBe(503); // Pulsar names no sign-in yet
    const old = await signIn({ login: "in_old" });
    await handles.sql(`DELETE FROM sticks_session_sign_in WHERE login = 'in_old'`);
    expect((await allow(old)).status).toBe(401); // from before this: the app signs in afresh and asks again
    expect((await post(ENGINE_SECRET, "/internal/owner-computer/act", { stick_id: bot.id, action: "screenshot" })).status).toBe(409);
    expect((await answer(pc, await card())).status).toBe(200);
  }, 60_000);

  it("takes a sign-in that Pulsar calls held, and one it can't place, for what they are", async () => {
    const pc = await signIn({ login: "in_pc" });
    const old = await signIn({ login: "in_old" });
    await handles.sql(`DELETE FROM sticks_session_sign_in WHERE login = 'in_old'`);
    expect((await answer(old, await card())).status).toBe(200);
    await allow(pc);
    expect((await answer(old, await card())).status).toBe(401);
    const fresh = await signIn({ login: "in_new", held: true });
    expect((await answer(fresh, await card())).body.json.message).toBe("Naledi is using your computer, so answer on your phone.");
    // Somebody else in the business is not touched.
    const other = await signIn({ login: "in_other" }, "anna@example.com");
    expect((await rpc(other, "preferences/update", {})).status).not.toBe(423);
  }, 60_000);

  it("keeps the card until Pulsar took the yes, and puts up a lost one again", async () => {
    const [pc, phone] = [await signIn({ login: "in_pc" }), await signIn({ login: "in_phone" })];
    await allow(pc);
    await act(pc, { action: "type", text: "hello" });
    await stop(pc);
    const done = await doneCard();
    delete answers["/sign-ins/end"];
    expect((await answer(phone, done, MAY_ANSWER.id)).status).not.toBe(200);
    expect(await open(done)).toBe(true);
    expect((await answer(pc, await card())).status).toBe(423);
    // The card is gone (somebody stopped it): asking for more from that computer brings it back.
    await prisma.run.update({ where: { id: done.runId }, data: { status: "cancelled" } });
    await handles.sql(`UPDATE sticks_computer_use SET tried_at = now() - interval '2 minutes'`);
    await answer(pc, await card());
    await expect.poll(async () => (await use())?.message_id !== done.messageId, { timeout: 10_000 }).toBe(true);
    answers["/sign-ins/end"] = { ok: true, logins: ["in_pc", "in_browser"] };
    expect((await answer(phone, await doneCard(), MAY_ANSWER.id)).status).toBe(200);
    expect((await answer(pc, await card())).status).toBe(200);
  }, 60_000);
});
