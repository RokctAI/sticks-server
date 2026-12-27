// The shared Sticks engine docker (Ray 2026-12-07: every docker stops bundling the engine; one engine per server)
// lives in its own container, so it cannot use a Pulsar docker's unix socket. Each tenant's Pulsar docker listens on
// the docker network instead (core pulsar/engine_socket.py, STICKS_PULSAR_LISTEN), and every call names the tenant's
// site in X-Sticks-Site; that Pulsar answers only for a site it serves. This module keeps where each tenant's Pulsar
// is (given at registration, POST /internal/tenants `pulsar_url`) and makes those calls. The unix socket path stays
// for engines still bundled in a docker.
import { request } from "node:http";
import type { SqlQuery } from "./plugin-draft-store.js";
import { ensureTenantsTable } from "./tenants.js";
import { siteKey } from "./caller-keys.js";
import { LESSON_RUNS_HOST_SPACE_SQL, LESSON_RUNS_TABLE_SQL } from "./lesson-runs.js";
import type { CreditsAnswer, CreditsTransport } from "./pulsar-credits.js";
import { SITE_SIGNATURE_HEADER, signSiteCall } from "./pulsar-signing.js";

export const TENANT_PULSAR_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_tenant_pulsar (
  tenant text PRIMARY KEY,
  url text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
)`;

/** A Pulsar docker's listener on the docker network: http://host:port, nothing else (no path, no credentials). */
const URL_RE = /^http:\/\/[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?:\d{1,5}$/;

export class PulsarLinkError extends Error {}

export function validPulsarUrl(value: unknown): string {
  if (typeof value !== "string") throw new PulsarLinkError("pulsar_url is invalid");
  const url = value.trim().toLowerCase().replace(/\/+$/, "");
  const port = Number(url.split(":").pop());
  if (!URL_RE.test(url) || !(port > 0 && port < 65536)) throw new PulsarLinkError("pulsar_url must be http://host:port");
  return url;
}

/** Stores (or moves, when the tenant changed docker) where a tenant's Pulsar listens. */
export async function setTenantPulsar(query: SqlQuery, tenant: string, url: unknown): Promise<string> {
  const clean = validPulsarUrl(url);
  await ensureTable(query, TENANT_PULSAR_TABLE_SQL);
  await query(
    `INSERT INTO sticks_tenant_pulsar (tenant, url) VALUES ($1, $2)
     ON CONFLICT (tenant) DO UPDATE SET url = EXCLUDED.url, updated_at = now()`,
    [tenant, clean],
  );
  return clean;
}

/** Where a tenant's Pulsar listens, or undefined (then the bundled unix socket, if any). */
export async function tenantPulsar(query: SqlQuery, tenant: string): Promise<string | undefined> {
  await ensureTable(query, TENANT_PULSAR_TABLE_SQL);
  const rows = (await query(`SELECT url FROM sticks_tenant_pulsar WHERE tenant = $1`, [tenant])) as Array<{ url: string }>;
  return rows[0]?.url;
}

/** Where a call goes: a bundled engine's unix socket, or a tenant's Pulsar on the network with its site. */
export type PulsarTarget = { socketPath: string } | { url: string; site: string; key?: string };

/** One POST to Pulsar's engine routes with the engine secret. Answers the parsed JSON body. */
export function pulsarCall(target: PulsarTarget, path: string, secret: string, body: unknown, timeoutMs = 20_000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const headers: Record<string, string | number> = {
      "content-type": "application/json",
      authorization: `Bearer ${"key" in target && target.key ? target.key : secret}`,
      "content-length": Buffer.byteLength(payload),
    };
    let where: { socketPath: string } | { host: string; port: number };
    if ("socketPath" in target) {
      where = { socketPath: target.socketPath };
    } else {
      const u = new URL(target.url);
      where = { host: u.hostname, port: Number(u.port) };
      headers["x-sticks-site"] = target.site;
      // The network listener checks this signature (core engine_socket.py): the site's key, the path and the exact body.
      if (secret) headers[SITE_SIGNATURE_HEADER] = signSiteCall(secret, target.site, path, payload);
    }
    const req = request({ ...where, path, method: "POST", headers, timeout: timeoutMs }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => (text += c));
      res.on("end", () => {
        if (res.statusCode && res.statusCode >= 500) return reject(new Error(`pulsar answered HTTP ${res.statusCode}`));
        try {
          resolve(JSON.parse(text) as Record<string, unknown>);
        } catch {
          reject(new Error(`pulsar answered HTTP ${res.statusCode} without JSON`));
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error("pulsar call timed out")));
    req.on("error", reject);
    req.end(payload);
  });
}

// Per-call DDL cost a round trip on every Pulsar and credits call. Each CREATE TABLE IF NOT EXISTS now runs once per
// query function (one per engine process); a failed run is retried on the next call.
const ensured = new WeakMap<SqlQuery, Map<string, Promise<unknown>>>();

/** Postgres fails one of two that make the same table at the same moment, also with IF NOT EXISTS. The other one made it. */
const madeBesideUs = (err: unknown): boolean => {
  const e = err as { code?: string; cause?: { code?: string; message?: string } } | undefined;
  return /^(23505|42P07|42710)$/.test(e?.code ?? e?.cause?.code ?? "") || /pg_(type|class)_\w+_index|tuple concurrently updated/.test(`${String(err)} ${e?.cause?.message ?? ""}`);
};
export function ensureTable(query: SqlQuery, sql: string): Promise<unknown> {
  let done = ensured.get(query);
  if (!done) ensured.set(query, (done = new Map()));
  let p = done.get(sql);
  if (!p) {
    // Not everybody who makes a table comes through here (day-limit.ts), so the one that lost the race asks once more.
    p = query(sql, [])
      .catch((err) => {
        if (madeBesideUs(err)) return query(sql, []);
        throw err;
      })
      .catch((err) => {
        done!.delete(sql);
        throw err;
      });
    done.set(sql, p);
  }
  return p;
}

// Per-tenant routing (shared engine). A shared engine serves many tenants, so every Pulsar call must reach the
// tenant whose Stick or person it is about. The bundled unix socket stays the fallback for a single-tenant engine.

/** The target of a tenant (by its engine organization): its Pulsar on the network, else the bundled socket. */
export async function targetForOrg(query: SqlQuery, org: string | undefined, socketPath?: string): Promise<PulsarTarget | undefined> {
  if (org) {
    await ensureTable(query, TENANT_PULSAR_TABLE_SQL);
    await ensureTenantsTable(query);
    const pulsarOf = async (o: string) =>
      (await query(
        `SELECT p.url, t.site FROM sticks_tenants t JOIN sticks_tenant_pulsar p ON p.tenant = t.tenant WHERE t.org_id = $1`,
        [o],
      )) as Array<{ url: string; site: string }>;
    let rows = await pulsarOf(org);
    if (!rows[0]) {
      // A live lesson's host has an organization of its own (lesson-host.ts); the school's tenant pays for it.
      const school = await schoolOfLessonOrg(query, org);
      if (school) rows = await pulsarOf(school);
    }
    if (rows[0]) {
      // The docker's own caller key (caller-keys.ts); the engine's secret only for a site registered before keys.
      const key = await siteKey(query, rows[0].site);
      return { url: rows[0].url, site: rows[0].site, ...(key ? { key } : {}) };
    }
  }
  return socketPath ? { socketPath } : undefined;
}

/** The school's organization for a lesson host's own organization, or undefined. */
export async function schoolOfLessonOrg(query: SqlQuery, org: string): Promise<string | undefined> {
  await ensureTable(query, LESSON_RUNS_TABLE_SQL);
  await ensureTable(query, LESSON_RUNS_HOST_SPACE_SQL);
  const rows = (await query(
    `SELECT ss."organizationId" AS org FROM sticks_lesson_runs r
       JOIN spaces hs ON hs.id = r.host_space_id JOIN spaces ss ON ss.id = r.space_id
      WHERE hs."organizationId" = $1 LIMIT 1`,
    [org],
  )) as Array<{ org: string }>;
  return rows[0]?.org;
}

/** The engine organization a Stick belongs to. */
export async function orgOfStick(query: SqlQuery, stickId: string | undefined): Promise<string | undefined> {
  if (!stickId) return undefined;
  const rows = (await query(`SELECT s."organizationId" AS org FROM bots b JOIN spaces s ON s.id = b."spaceId" WHERE b.id = $1`, [stickId])) as Array<{
    org: string;
  }>;
  return rows[0]?.org;
}

export const CREDIT_RUN_ORG_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_credit_run_org (
  run_id text PRIMARY KEY,
  org text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
)`;

async function callTarget(target: PulsarTarget | undefined, path: string, secret: string, body: Record<string, unknown>): Promise<CreditsAnswer> {
  if (!target) return { ok: false, reason: "service_unavailable" };
  const parsed = await pulsarCall(target, path, secret, body, 10_000);
  return { ...parsed, ok: parsed.ok === true } as CreditsAnswer;
}

/**
 * Credits calls for one tenant, chosen by organization (the signed-in person's, for app routes). Answers
 * service_unavailable when the tenant has no Pulsar and there is no bundled socket.
 */
export function orgCreditsTransport(query: SqlQuery, secret: string, org: string | undefined, socketPath?: string): CreditsTransport {
  return { call: async (path, body) => callTarget(await targetForOrg(query, org, socketPath), path, secret, body) };
}

/**
 * Credits calls for runs: reserve carries the Stick, so its tenant is found then and kept per run (in the
 * database, so a boot settle after a crash still reaches the right tenant); extend and settle reuse it.
 */
export function runCreditsTransport(query: SqlQuery, secret: string, socketPath?: string): CreditsTransport {
  return {
    call: async (path, body) => {
      await ensureTable(query, CREDIT_RUN_ORG_TABLE_SQL);
      const run = typeof body.run === "string" ? body.run : undefined;
      let org: string | undefined;
      if (path === "/credits/reserve") {
        org = await orgOfStick(query, typeof body.stick === "string" ? body.stick : undefined);
        if (run && org) await query(`INSERT INTO sticks_credit_run_org (run_id, org) VALUES ($1, $2) ON CONFLICT (run_id) DO NOTHING`, [run, org]);
      } else if (run) {
        const rows = (await query(`SELECT org FROM sticks_credit_run_org WHERE run_id = $1`, [run])) as Array<{ org: string }>;
        org = rows[0]?.org;
      }
      // A balance asked for a run goes to that run's tenant; Pulsar's /credits/balance takes no run, so it is left out.
      const sent = path === "/credits/balance" ? Object.fromEntries(Object.entries(body).filter(([k]) => k !== "run")) : body;
      const answer = await callTarget(await targetForOrg(query, org, socketPath), path, secret, sent);
      if (path === "/credits/settle" && run && answer.ok) await query(`DELETE FROM sticks_credit_run_org WHERE run_id = $1`, [run]);
      return answer;
    },
  };
}

/**
 * A tenant's Pulsar web origin (its /api routes) by site: the same docker host as its engine listener, on the web
 * port (STICKS_PULSAR_WEB_PORT, default 8000). Undefined when the site has no registered Pulsar.
 */
export async function siteWebOrigin(query: SqlQuery, site: string, webPort = 8000): Promise<string | undefined> {
  await ensureTable(query, TENANT_PULSAR_TABLE_SQL);
  await ensureTenantsTable(query);
  const rows = (await query(
    `SELECT p.url FROM sticks_tenants t JOIN sticks_tenant_pulsar p ON p.tenant = t.tenant WHERE t.site = $1`,
    [site],
  )) as Array<{ url: string }>;
  if (!rows[0]) return undefined;
  return rows[0].url.replace(/:\d+$/, `:${webPort}`);
}

/**
 * Engram (end-of-day memory) for each chat's own tenant: the chat's organization picks the tenant's Pulsar. `round` is how
 * often the chat was emptied, so Pulsar drops what it kept from before. A chat that was deleted or emptied while it was being
 * summarised has no summary any more, and nothing is written of it.
 */
export function tenantEngram(query: SqlQuery, secret: string, fallback?: { socketPath: string; tenant: string }) {
  return {
    remember: async ({ chatId, day, facts }: { chatId: string; day: string; facts: string }) => {
      const rows = (await query(
        `SELECT s."organizationId" AS org, t.tenant, th."historyCompactionGeneration" AS round, th."historyCompactionSummary" IS NOT NULL AS summarised
           FROM threads th JOIN spaces s ON s.id = th."spaceId"
           LEFT JOIN sticks_tenants t ON t.org_id = s."organizationId" WHERE th.id = $1`,
        [chatId],
      )) as Array<{ org: string; tenant: string | null; round: number; summarised: boolean }>;
      const chat = rows[0];
      if (!chat?.summarised) throw new Error("end of day: this chat was deleted or emptied meanwhile");
      const target = await targetForOrg(query, chat.org, fallback?.socketPath);
      const tenant = chat.tenant ?? fallback?.tenant ?? "";
      if (!target) throw new Error("end of day: this chat's tenant has no Pulsar");
      const r = await pulsarCall(target, "/engram/remember", secret, { tenant, chat: chatId, day, facts, round: Number(chat.round) });
      if (r.ok !== true) throw new Error(`end of day: Engram refused the write: ${String(r.reason ?? "no reason")}`);
    },
  };
}
