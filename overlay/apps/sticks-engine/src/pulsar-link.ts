// The shared Sticks engine docker (Ray 2026-12-07: every docker stops bundling the engine; one engine per server)
// lives in its own container, so it cannot use a Pulsar docker's unix socket. Each tenant's Pulsar docker listens on
// the docker network instead (core pulsar/engine_socket.py, STICKS_PULSAR_LISTEN), and every call names the tenant's
// site in X-Sticks-Site; that Pulsar answers only for a site it serves. This module keeps where each tenant's Pulsar
// is (given at registration, POST /internal/tenants `pulsar_url`) and makes those calls. The unix socket path stays
// for engines still bundled in a docker.
import { request } from "node:http";
import type { SqlQuery } from "./plugin-draft-store.js";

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
  await query(TENANT_PULSAR_TABLE_SQL, []);
  await query(
    `INSERT INTO sticks_tenant_pulsar (tenant, url) VALUES ($1, $2)
     ON CONFLICT (tenant) DO UPDATE SET url = EXCLUDED.url, updated_at = now()`,
    [tenant, clean],
  );
  return clean;
}

/** Where a tenant's Pulsar listens, or undefined (then the bundled unix socket, if any). */
export async function tenantPulsar(query: SqlQuery, tenant: string): Promise<string | undefined> {
  await query(TENANT_PULSAR_TABLE_SQL, []);
  const rows = (await query(`SELECT url FROM sticks_tenant_pulsar WHERE tenant = $1`, [tenant])) as Array<{ url: string }>;
  return rows[0]?.url;
}

/** Where a call goes: a bundled engine's unix socket, or a tenant's Pulsar on the network with its site. */
export type PulsarTarget = { socketPath: string } | { url: string; site: string };

/** One POST to Pulsar's engine routes with the engine secret. Answers the parsed JSON body. */
export function pulsarCall(target: PulsarTarget, path: string, secret: string, body: unknown, timeoutMs = 20_000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const headers: Record<string, string | number> = {
      "content-type": "application/json",
      authorization: `Bearer ${secret}`,
      "content-length": Buffer.byteLength(payload),
    };
    let where: { socketPath: string } | { host: string; port: number };
    if ("socketPath" in target) {
      where = { socketPath: target.socketPath };
    } else {
      const u = new URL(target.url);
      where = { host: u.hostname, port: Number(u.port) };
      headers["x-sticks-site"] = target.site;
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
