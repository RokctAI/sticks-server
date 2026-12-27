import { createHmac, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { pulsarFront, SIGN_IN_PATH } from "./pulsar-front.js";
import { isClosedAuthPath, placeholderEmail, sessionTokenFrom, signSessionToken, userIdentity } from "./pulsar-session.js";
import { privateKeyFromRawBase64, publicKeyFromRawBase64, signEnvelope, type TokenBody } from "@rokct/hub-token";
import type { NodeEnv } from "./serve.js";
import { registerTenant } from "./tenants.js";
import { drainingOrgs } from "./drain.js";

const TENANT = "t_1";
const SENDER = { kind: "site", id: "acme.example" };
const NOW = new Date("2026-11-20T10:00:00Z");
const SECRET = "test-auth-secret-with-enough-length";

const pair = generateKeyPairSync("ed25519");
const privateRaw = (pair.privateKey.export({ format: "der", type: "pkcs8" }) as Buffer).subarray(-32).toString("base64");
const publicRaw = (pair.publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("base64");

function bearerFor(role: string, nonce: string): string {
  const body: TokenBody = { tenant: TENANT, user: "u-1", role, exp: NOW.getTime() / 1000 + 300 };
  const envelope = signEnvelope(body, {
    privateKey: privateKeyFromRawBase64(privateRaw),
    sender: SENDER,
    nowSeconds: NOW.getTime() / 1000,
    nonce,
  });
  const b64 = Buffer.from(JSON.stringify(envelope), "utf8").toString("base64");
  return `Bearer ${b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}

/** A fake database: records each statement and answers the few reads the session layer makes. */
/** `assigned` (default true): the signing-in member has an assigned Stick. */
function fakeDb(opts: { org?: string; space?: string; guestTokens?: string[]; adminTokens?: string[]; assigned?: boolean } = {}) {
  const calls: Array<{ sql: string; values: unknown[] }> = [];
  const query = async (sql: string, values: unknown[] = []) => {
    calls.push({ sql, values });
    if (sql.includes("FROM organization")) return opts.org ? [{ id: opts.org }] : [];
    if (sql.includes("FROM spaces")) return opts.space ? [{ id: opts.space }] : [];
    if (sql.includes("FROM sticks_assignments")) return opts.assigned === false ? [] : [{}];
    if (sql.includes('JOIN "user"')) return (opts.adminTokens ?? []).includes(values[0] as string) && values[1] === "ray@hub.example" ? [{}] : [];
    if (sql.includes("JOIN sticks_guest")) return (opts.guestTokens ?? []).includes(values[0] as string) ? [{}] : [];
    return [];
  };
  return { calls, query };
}

const inner = { fetch: async () => new Response("upstream") };
const env = {} as NodeEnv;
const front = (db: ReturnType<typeof fakeDb>, key = publicRaw) =>
  pulsarFront(inner, {
    query: db.query,
    authSecret: SECRET,
    publicKey: () => (key ? publicKeyFromRawBase64(key) : undefined),
    sender: SENDER,
    tenant: TENANT,
    now: () => NOW,
  });
const post = (path: string, headers: Record<string, string> = {}) =>
  new Request(`http://engine${path}`, { method: "POST", headers });

describe("Pulsar sign-in (brief task 9 session layer)", () => {
  it("a valid token opens a session: user, membership with the mapped role, and a signed bearer", async () => {
    const db = fakeDb({ org: "org-1", space: "space-1" });
    const res = await front(db).fetch(post(SIGN_IN_PATH, { authorization: bearerFor("Sticks Admin", "n1") }), env);
    expect(res.status).toBe(200);
    const { token, expiresAt } = (await res.json()) as { token: string; expiresAt: string };
    const [raw, sig] = token.split(".");
    expect(sig).toBe(createHmac("sha256", SECRET).update(raw!).digest("base64"));
    expect(expiresAt).toBe("2026-11-20T22:00:00.000Z");
    const sqls = db.calls.map((c) => c.sql);
    expect(sqls.some((s) => s.includes('INSERT INTO "user"'))).toBe(true);
    expect(db.calls.find((c) => c.sql.includes("INSERT INTO member"))?.values).toContain("admin");
    expect(db.calls.find((c) => c.sql.includes("INSERT INTO space_members"))?.values).toContain("space-1");
    expect(db.calls.find((c) => c.sql.includes("INSERT INTO session"))?.values).toContain(raw);
    expect(sqls.some((s) => s.includes("DELETE FROM sticks_guest"))).toBe(true);
  });

  it("a guest token records the guest flag", async () => {
    const db = fakeDb({ org: "org-1" });
    const res = await front(db).fetch(post(SIGN_IN_PATH, { authorization: bearerFor("Sticks Guest", "n2") }), env);
    expect(res.status).toBe(200);
    expect(db.calls.some((c) => c.sql.includes("INSERT INTO sticks_guest"))).toBe(true);
  });

  it("a bad token, a replay and a missing key are refused without touching the database", async () => {
    const db = fakeDb();
    const app = front(db);
    expect((await app.fetch(post(SIGN_IN_PATH, { authorization: "Bearer nope" }), env)).status).toBe(401);
    const once = bearerFor("Sticks Member", "n3");
    expect((await app.fetch(post(SIGN_IN_PATH, { authorization: once }), env)).status).toBe(200);
    const calls = db.calls.length;
    const replay = await app.fetch(post(SIGN_IN_PATH, { authorization: once }), env);
    expect(replay.status).toBe(401);
    expect(await replay.json()).toEqual({ error: "replay" });
    expect(db.calls.length).toBe(calls);
    expect((await front(db, "").fetch(post(SIGN_IN_PATH, { authorization: once }), env)).status).toBe(401);
  });

  it("a member or guest with no assigned Stick is refused; the owner is not (Ray 2026-12-06)", async () => {
    const db = fakeDb({ org: "org-1", assigned: false });
    const res = await front(db).fetch(post(SIGN_IN_PATH, { authorization: bearerFor("Sticks Member", "n9") }), env);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "no_stick_assigned" });
    expect((await front(db).fetch(post(SIGN_IN_PATH, { authorization: bearerFor("Sticks Guest", "n10") }), env)).status).toBe(403);
    expect((await front(db).fetch(post(SIGN_IN_PATH, { authorization: bearerFor("Sticks Owner", "n11") }), env)).status).toBe(200);
  });

  it("other sign-in routes are closed; reading the session and signing out stay open", async () => {
    for (const path of ["/api/auth/sign-in/email", "/api/auth/sign-up/email", "/api/auth/email-otp/send-verification-otp",
      "/api/auth/passkey/generate-authenticate-options", "/api/auth/sign-in/social", "/api/auth/callback/oidc"]) {
      expect(isClosedAuthPath(path)).toBe(true);
      expect((await front(fakeDb()).fetch(post(path), env)).status).toBe(404);
    }
    for (const path of ["/api/auth/get-session", "/api/auth/sign-out", "/api/auth/capabilities"]) {
      expect(isClosedAuthPath(path)).toBe(false);
    }
    expect(isClosedAuthPath("/rpc/chat.send")).toBe(false);
  });

  it("the hub admin's account can't be deleted; anyone else's delete goes on as before (Ray 2026-12-12)", async () => {
    const before = process.env.HUB_ADMIN_EMAIL;
    process.env.HUB_ADMIN_EMAIL = "Ray@hub.example";
    try {
      const app = front(fakeDb({ adminTokens: ["admintok"] }));
      const admin = { authorization: `Bearer ${signSessionToken("admintok", SECRET)}` };
      const res = await app.fetch(post("/api/auth/delete-user", admin), env);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "hub_admin_cannot_delete" });
      const asCookie = { cookie: `better-auth.session_token=${signSessionToken("admintok", SECRET)}` };
      expect((await app.fetch(post("/api/auth/delete-user", asCookie), env)).status).toBe(403);
      const other = { authorization: `Bearer ${signSessionToken("othertok", SECRET)}` };
      expect((await app.fetch(post("/api/auth/delete-user", other), env)).status).not.toBe(403);
    } finally {
      if (before === undefined) delete process.env.HUB_ADMIN_EMAIL; else process.env.HUB_ADMIN_EMAIL = before;
    }
  });

  it("a guest session may read but not write; other sessions pass through", async () => {
    const db = fakeDb({ guestTokens: ["guesttok"] });
    const app = front(db);
    const guest = { authorization: `Bearer ${signSessionToken("guesttok", SECRET)}` };
    expect((await app.fetch(post("/rpc/chat.send", guest), env)).status).toBe(403);
    expect(await (await app.fetch(new Request("http://engine/rpc/x", { headers: guest }), env)).text()).toBe("upstream");
    const member = { authorization: `Bearer ${signSessionToken("membertok", SECRET)}` };
    expect(await (await app.fetch(post("/rpc/chat.send", member), env)).text()).toBe("upstream");
  });

  it("a guest's cookie is still a guest when the request also sends a bearer", async () => {
    const db = fakeDb({ guestTokens: ["guesttok"] });
    const app = front(db);
    const both = { authorization: `Bearer ${signSessionToken("notaguest", SECRET)}`, cookie: `better-auth.session_token=${signSessionToken("guesttok", SECRET)}` };
    expect((await app.fetch(post("/rpc/chat.send", both), env)).status).toBe(403);
  });

  it("reads the session token from the bearer or the cookie", () => {
    expect(sessionTokenFrom(new Headers({ authorization: "Bearer abc.sig" }))).toBe("abc");
    expect(sessionTokenFrom(new Headers({ cookie: "x=1; better-auth.session_token=def.s%3D" }))).toBe("def");
    expect(sessionTokenFrom(new Headers({ cookie: "__Secure-better-auth.session_token=ghi.s" }))).toBe("ghi");
    expect(sessionTokenFrom(new Headers())).toBeUndefined();
  });

  it("the placeholder email can never receive mail", () => {
    expect(placeholderEmail("U 1", "T_1")).toBe("u-1@t_1.sticks.invalid");
    expect(userIdentity("Administrator", "hub", true, { HUB_ADMIN_EMAIL: "Admin@UseSticks.com" })).toEqual({ email: "admin@usesticks.com", name: "Admin" });
    expect(userIdentity("Administrator", "acme", false, { HUB_ADMIN_EMAIL: "admin@usesticks.com" }).email).toBe("administrator@acme.sticks.invalid");
    expect(userIdentity("Administrator", "hub", false, { HUB_ADMIN_EMAIL: "admin@usesticks.com" }).email).toBe("administrator@hub.sticks.invalid");
    expect(userIdentity("jane@acme.co", "acme", false, {}).email).toBe("jane-acme.co@acme.sticks.invalid");
  });

  it("two tenants in one engine: each signs in with its own key into its own organization", async () => {
    const other = generateKeyPairSync("ed25519");
    const otherPriv = (other.privateKey.export({ format: "der", type: "pkcs8" }) as Buffer).subarray(-32).toString("base64");
    const otherPub = (other.publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("base64");
    const reg = async () => [] as unknown[];
    const a = await registerTenant(reg, { tenant: "acme", site: "acme.shared", company: "Acme", publicKey: publicRaw });
    const b = await registerTenant(reg, { tenant: "beta", site: "beta.shared", company: "Beta", publicKey: otherPub });
    const tokenFor = (tenant: string, site: string, priv: string, nonce: string, user = "Administrator") => {
      const envelope = signEnvelope({ tenant, user, role: "Sticks Owner", exp: NOW.getTime() / 1000 + 300 }, {
        privateKey: privateKeyFromRawBase64(priv), sender: { kind: "site", id: site }, nowSeconds: NOW.getTime() / 1000, nonce,
      });
      return `Bearer ${Buffer.from(JSON.stringify(envelope)).toString("base64url")}`;
    };
    const db = fakeDb();
    const f = front(db, "");
    expect((await f.fetch(post(SIGN_IN_PATH, { authorization: tokenFor("acme", "acme.shared", privateRaw, "m1") }), env)).status).toBe(200);
    expect((await f.fetch(post(SIGN_IN_PATH, { authorization: tokenFor("beta", "beta.shared", otherPriv, "m2") }), env)).status).toBe(200);
    const members = db.calls.filter((c) => c.sql.startsWith("INSERT INTO member"));
    expect(members.map((c) => [c.values[1], c.values[2]])).toEqual([[a.orgId, "acme/Administrator"], [b.orgId, "beta/Administrator"]]);
    // A tenant cannot sign in as another: beta's key does not verify a token claiming acme's site.
    const forged = await f.fetch(post(SIGN_IN_PATH, { authorization: tokenFor("acme", "acme.shared", otherPriv, "m3") }), env);
    expect(forged.status).toBe(401);
    // A Pulsar user name with a slash could land on another tenant's engine user id: refused.
    const slash = await f.fetch(post(SIGN_IN_PATH, { authorization: tokenFor("acme", "acme.shared", privateRaw, "m4", "beta/Administrator") }), env);
    expect(slash.status).toBe(401);
  });

  it("one Pulsar site for every business: one key, each business's own address is its own tenant (Ray 2026-12-18)", async () => {
    // One site for the hub and every business (Ray 2026-12-18: "one site for all tenants"); each business works at
    // <abbr>.usesticks.com. Every business is registered with the site's one key under its own address, so each still
    // gets its own organization and space, and the token's tenant must match the address that signed it.
    const reg = async () => [] as unknown[];
    const a = await registerTenant(reg, { tenant: "acme", site: "acme.usesticks.com", company: "Acme", publicKey: publicRaw });
    const b = await registerTenant(reg, { tenant: "beta", site: "beta.usesticks.com", company: "Beta", publicKey: publicRaw });
    expect(a.orgId).not.toBe(b.orgId);
    expect(a.spaceId).not.toBe(b.spaceId);
    const tokenFor = (tenant: string, site: string, nonce: string) => {
      const envelope = signEnvelope({ tenant, user: "Administrator", role: "Sticks Owner", exp: NOW.getTime() / 1000 + 300 }, {
        privateKey: privateKeyFromRawBase64(privateRaw), sender: { kind: "site", id: site }, nowSeconds: NOW.getTime() / 1000, nonce,
      });
      return `Bearer ${Buffer.from(JSON.stringify(envelope)).toString("base64url")}`;
    };
    const db = fakeDb();
    const f = front(db, "");
    expect((await f.fetch(post(SIGN_IN_PATH, { authorization: tokenFor("acme", "acme.usesticks.com", "s1") }), env)).status).toBe(200);
    expect((await f.fetch(post(SIGN_IN_PATH, { authorization: tokenFor("beta", "beta.usesticks.com", "s2") }), env)).status).toBe(200);
    const members = db.calls.filter((c) => c.sql.startsWith("INSERT INTO member"));
    expect(members.map((c) => [c.values[1], c.values[2]])).toEqual([[a.orgId, "acme/Administrator"], [b.orgId, "beta/Administrator"]]);
    // The key is shared, so the address decides the business: a token sent from beta's address that claims acme is
    // refused, and so is one from an address no business is registered under.
    expect((await f.fetch(post(SIGN_IN_PATH, { authorization: tokenFor("acme", "beta.usesticks.com", "s3") }), env)).status).toBe(401);
    expect((await f.fetch(post(SIGN_IN_PATH, { authorization: tokenFor("acme", "nobody.usesticks.com", "s4") }), env)).status).toBe(401);
    expect(db.calls.filter((c) => c.sql.startsWith("INSERT INTO member"))).toHaveLength(2);
  });

  it("a platform administrator's token notes the platform address for their calls; anyone else's clears it (agent queue item 130)", async () => {
    await registerTenant(async () => [] as unknown[], { tenant: "acme", site: "acme.usesticks.com", company: "Acme", publicKey: publicRaw });
    const tokenFor = (nonce: string, more: Record<string, unknown> = {}) => {
      const body = { tenant: "acme", user: "ray@usesticks.com", role: "Sticks Admin", exp: NOW.getTime() / 1000 + 300, ...more };
      const envelope = signEnvelope(body, {
        privateKey: privateKeyFromRawBase64(privateRaw), sender: { kind: "site", id: "acme.usesticks.com" }, nowSeconds: NOW.getTime() / 1000, nonce,
      });
      return { envelope, bearer: (e: unknown) => `Bearer ${Buffer.from(JSON.stringify(e)).toString("base64url")}` };
    };
    const signIn = async (authorization: string) => {
      const db = fakeDb();
      const status = (await front(db, "").fetch(post(SIGN_IN_PATH, { authorization }), env)).status;
      return { status, notes: db.calls.filter((c) => c.sql.includes("sticks_platform_caller")) };
    };
    const admin = tokenFor("p1", { platform_site: "platform.usesticks.com" });
    const noted = await signIn(admin.bearer(admin.envelope));
    expect(noted.status).toBe(200);
    expect(noted.notes.map((c) => c.values)).toEqual([["acme/ray@usesticks.com", "platform.usesticks.com"]]);
    const plain = tokenFor("p2");
    const cleared = await signIn(plain.bearer(plain.envelope));
    expect(cleared.notes.map((c) => [c.sql.startsWith("DELETE"), c.values])).toEqual([[true, ["acme/ray@usesticks.com"]]]);
    // An address added to someone's own token breaks its signature, and one that is no host name is not kept.
    const forged = tokenFor("p3");
    const added = { ...forged.envelope, body: { ...(forged.envelope.body as object), platform_site: "platform.usesticks.com" } };
    expect((await signIn(forged.bearer(added))).status).toBe(401);
    const odd = tokenFor("p4", { platform_site: "evil.example/x y" });
    expect((await signIn(odd.bearer(odd.envelope))).notes.every((c) => c.sql.startsWith("DELETE"))).toBe(true);
  });
});

describe("a pupil signed in to a live lesson (lesson-host.ts)", () => {
  it("writes to the host, reads their own chat and signs out, and nothing else; other people are not held back", async () => {
    const pupil = `lesson-${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}-${"a".repeat(32)}`;
    const query = async (sql: string, values: unknown[] = []) => (sql.includes("FROM session s WHERE") ? [{ user_id: { p: pupil, s: "acme/lesson-planner@x.co" }[values[0] as string] ?? null, org: "o" }] : []);
    const f = pulsarFront(inner, { query, authSecret: SECRET, publicKey: () => undefined, sender: SENDER, tenant: TENANT, now: () => NOW });
    const status = async (path: string, headers: Record<string, string>) => (await f.fetch(post(path, headers), env)).status;
    const bearer = (token: string) => ({ authorization: `Bearer ${token}.sig` });
    for (const path of ["/rpc/threads/send", "/rpc/threads/messages", "/api/auth/sign-out"]) expect(await status(path, bearer("p")), path).toBe(200);
    for (const path of ["/rpc/bots/create", "/rpc/threads/get", "/internal/credits", "/rpc/threads/send/x"]) {
      expect(await status(path, bearer("p")), path).toBe(403);
      expect(await status(path, { ...bearer("s"), cookie: "better-auth.session_token=p.sig" }), path).toBe(403);
      expect(await status(path, bearer("s")), path).toBe(200);
    }
  });
});

describe("hub owner's sign-in and the hub team space (hub-team.ts)", () => {
  const hubToken = (site: string, nonce: string, user: string) => {
    const envelope = signEnvelope({ tenant: "hub", user, role: "Sticks Owner", exp: NOW.getTime() / 1000 + 300 }, {
      privateKey: privateKeyFromRawBase64(privateRaw), sender: { kind: "site", id: site }, nowSeconds: NOW.getTime() / 1000, nonce,
    });
    return `Bearer ${Buffer.from(JSON.stringify(envelope)).toString("base64url")}`;
  };
  const signIn = async (on: boolean, site: string, nonce: string, user = "Administrator") => {
    await registerTenant(async () => [] as unknown[], { tenant: "hub", site, company: "Hub", publicKey: publicRaw });
    const db = fakeDb();
    const f = pulsarFront(inner, {
      query: db.query, authSecret: SECRET, publicKey: () => undefined, sender: SENDER, tenant: TENANT, now: () => NOW,
      env: on ? { STICKS_HUB_TEAM_SPACE: "1" } : {},
    });
    expect((await f.fetch(post(SIGN_IN_PATH, { authorization: hubToken(site, nonce, user) }), env)).status).toBe(200);
    return db.calls;
  };

  it("makes the hub's own space and its senior chief of staff only once switched on", async () => {
    const off = await signIn(false, "hub-off.usesticks.com", "h1");
    expect(off.some((c) => c.sql.includes("INSERT INTO spaces"))).toBe(false);
    expect(off.some((c) => c.values.includes("sticks-hub-senior-chief-of-staff"))).toBe(false);
    const on = await signIn(true, "hub-on.usesticks.com", "h2");
    expect(on.find((c) => c.sql.includes("INSERT INTO spaces"))?.values).toContain("Sticks hub");
    expect(on.some((c) => c.sql.includes("INSERT INTO bots") && c.values.includes("sticks-hub-senior-chief-of-staff"))).toBe(true);
  });

  it("another owner of the platform's business signs in without the hub's Sticks or its space (agent queue item 385)", async () => {
    const calls = await signIn(true, "hub-second.usesticks.com", "h3", "second@example.com");
    expect(calls.some((c) => c.sql.includes("INSERT INTO session"))).toBe(true);
    expect(calls.some((c) => c.sql.includes("INSERT INTO bots") || c.sql.includes("sticks_hub_team_space"))).toBe(false);
  });
});

describe("drain one tenant (drain {site}; many tenants)", () => {
  it("refuses writes of the draining tenant's sessions only; reads and other tenants go through", async () => {
    const sessions: Record<string, string> = { tokA: "org-A", tokB: "org-B" };
    const query = async (sql: string, values: unknown[] = []) =>
      sql.includes("activeOrganizationId") ? (sessions[values[0] as string] ? [{ org: sessions[values[0] as string], member_org: null }] : []) : [];
    const f = pulsarFront(inner, { query, authSecret: SECRET, publicKey: () => publicKeyFromRawBase64(publicRaw), sender: SENDER, tenant: TENANT, now: () => NOW });
    const req = (method: string, tok: string) =>
      new Request("http://engine/api/threads", { method, headers: { authorization: `Bearer ${signSessionToken(tok, SECRET)}` } });
    drainingOrgs.add("org-A");
    try {
      const a = await f.fetch(req("POST", "tokA"), env);
      expect(a.status).toBe(503);
      expect(await a.json()).toEqual({ error: "moving", retry: true });
      expect((await f.fetch(req("GET", "tokA"), env)).status).toBe(200);
      expect((await f.fetch(req("POST", "tokB"), env)).status).toBe(200);
    } finally {
      drainingOrgs.clear();
    }
    expect((await f.fetch(req("POST", "tokA"), env)).status).toBe(200);
  });
});

describe("two first sign-ins of one person at the same moment", () => {
  const refusing = (times: number, message: string) => {
    const db = fakeDb({ org: "org-1", space: "space-1" });
    let left = times;
    const query = async (sql: string, values: unknown[] = []) => {
      if (sql.startsWith('INSERT INTO "user"') && left-- > 0) throw new Error(message);
      return db.query(sql, values);
    };
    return front({ ...db, query });
  };
  const TAKEN = 'duplicate key value violates unique constraint "user_email_key"';

  it("signs in the one the database refused, on a second try", async () => {
    const res = await refusing(1, TAKEN).fetch(post(SIGN_IN_PATH, { authorization: bearerFor("Sticks Owner", "race-1") }), env);
    expect(res.status).toBe(200);
  });

  it("still fails when the email is somebody else's, or for any other fault", async () => {
    await expect(refusing(2, TAKEN).fetch(post(SIGN_IN_PATH, { authorization: bearerFor("Sticks Owner", "race-2") }), env)).rejects.toThrow("user_email_key");
    await expect(refusing(1, "connection lost").fetch(post(SIGN_IN_PATH, { authorization: bearerFor("Sticks Owner", "race-3") }), env)).rejects.toThrow("connection lost");
  });
});
