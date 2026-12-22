// Calls the docker's one Pulsar for one tenant's site (many tenants, step 2). Pulsar picks the site from the Host
// header only, and Node's fetch replaces a custom Host with the URL's host, so this uses node:http(s) directly:
// the connection goes to the docker's Pulsar address and Host names the tenant's site.
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

export type SiteFetch = (url: string, init: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<Response>;

/**
 * On the shared engine (one per server) each tenant's Pulsar is in its own docker, so the docker address in
 * STICKS_PULSAR_URL is only a default: the engine registers a lookup from site to that tenant's Pulsar origin
 * (http://host:port), and every call for a site goes there. A bundled engine registers none.
 */
let siteOrigin: ((site: string) => Promise<string | undefined>) | undefined;
export function useSiteOrigins(lookup: ((site: string) => Promise<string | undefined>) | undefined): void {
  siteOrigin = lookup;
}

/**
 * A fetch-like call that sends `Host: site` when a site is given; plain fetch otherwise. `host` asks that same Pulsar for
 * another of its addresses (the platform address, person-gateway.ts); the connection still goes to the site's own Pulsar.
 */
export function fetchForSite(site: string | undefined, timeoutMs = 30_000, host: string | undefined = site): SiteFetch {
  if (!site) return (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  return async (url, init) => {
    const origin = siteOrigin ? await siteOrigin(site) : undefined;
    return send(origin ? new URL(url.replace(/^https?:\/\/[^/]+/, origin)) : new URL(url), init);
  };
  function send(u: URL, init: { method?: string; headers?: Record<string, string>; body?: string }): Promise<Response> {
    return new Promise<Response>((resolve, reject) => {
      const send = u.protocol === "https:" ? httpsRequest : httpRequest;
      const req = send(
        {
          host: u.hostname,
          port: u.port || undefined,
          path: `${u.pathname}${u.search}`,
          method: init.method ?? "GET",
          // Content-Length, not chunked: Pulsar's WSGI server reads only CONTENT_LENGTH bytes, so a chunked body
          // arrived empty and every forwarded gateway call answered 400 "cmd is required".
          headers: {
            ...(init.headers ?? {}),
            host,
            ...(init.body !== undefined ? { "content-length": String(Buffer.byteLength(init.body)) } : {}),
          },
          ...(u.protocol === "https:" ? { servername: u.hostname } : {}),
          timeout: timeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () =>
            resolve(new Response(Buffer.concat(chunks), { status: res.statusCode ?? 502, headers: { "content-type": String(res.headers["content-type"] ?? "application/json") } })),
          );
          res.on("error", reject);
        },
      );
      // `timeout` is idle-only: a reply that trickles in never trips it, so a total deadline backs it up.
      const deadline = setTimeout(() => req.destroy(new Error("Pulsar did not answer in time")), timeoutMs);
      deadline.unref?.();
      req.on("close", () => clearTimeout(deadline));
      req.on("timeout", () => req.destroy(new Error("Pulsar did not answer in time")));
      req.on("error", reject);
      if (init.body !== undefined) req.write(init.body);
      req.end();
    });
  }
}
