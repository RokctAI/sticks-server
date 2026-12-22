// A person's own Pulsar calls through sticks-server (Ray, 2026-12-03: "for pulsar we still need to go through
// sticks"). The app keeps calling Pulsar's one gateway (POST /api/v1/method/rokct.platform.api, every SDK that
// uses PlatformGateway) but at this server's address. The call needs the person's engine session (Authorization)
// and their own Pulsar token (X-Pulsar-Token, as the Stick-account setup already takes it). It goes on to their
// tenant's Pulsar site unchanged, so it runs with their rights; a Stick's calls keep using the Stick's own account.
// A platform administrator's token counts at the platform address only, so their call goes there with the business their
// session is in named in X-Pulsar-Space (platform-callers.ts); a value the app sends in that header is never passed on.
// Nothing here is stored or logged. Sign-up and purchases stay on the hub and never come here.
import type { SqlQuery } from "./plugin-draft-store.js";
import { SPACE_HEADER } from "./platform-callers.js";
import { sessionTokenFrom } from "./pulsar-session.js";

export const PERSON_GATEWAY_PATH = "/api/v1/method/rokct.platform.api";

export type PersonGatewayDeps = {
  query: SqlQuery;
  /** Pulsar's base URL inside the docker (STICKS_PULSAR_URL), no trailing slash. */
  pulsarUrl: string;
  /** The person's tenant site, from their session; undefined on a one-tenant docker. */
  siteForSession: (rawSession: string) => Promise<string | undefined>;
  /** True when this docker serves registered tenants, so a session with no site must be refused. */
  sharedTenants: () => Promise<boolean>;
  /** Set for a platform administrator's session: the platform address, and the business the session is in. */
  platformCaller: (rawSession: string) => Promise<{ platformSite: string; business: string } | undefined>;
  /** A call to the Pulsar that serves `site`, asking for `host` when given (else for the site itself). */
  fetchForSite: (site: string | undefined, host?: string) => (url: string, init: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<Response>;
  now?: () => Date;
};

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** The Authorization value Pulsar expects for the person's token: kept as given when it names its scheme. */
export function pulsarAuthorization(token: string): string {
  const t = token.trim();
  return /^(bearer|token|basic)\s/i.test(t) ? t : `Bearer ${t}`;
}

export async function personGateway(request: Request, deps: PersonGatewayDeps): Promise<Response> {
  if (request.method !== "POST") return json(405, { error: "method not allowed" });
  const raw = sessionTokenFrom(request.headers);
  const now = (deps.now ?? (() => new Date()))();
  const signed = raw
    ? ((await deps.query(`SELECT 1 FROM session WHERE token = $1 AND "expiresAt" > $2 LIMIT 1`, [raw, now])) as unknown[]).length > 0
    : false;
  const pulsarToken = request.headers.get("x-pulsar-token")?.trim();
  if (!raw || !signed || !pulsarToken) return json(401, { error: "unauthorized" });
  const site = await deps.siteForSession(raw);
  if (!site && (await deps.sharedTenants())) return json(503, { error: "Your tenant is not known on this docker" });
  const platform = site ? await deps.platformCaller(raw) : undefined;
  const body = await request.text();
  const res = await deps.fetchForSite(site, platform?.platformSite)(`${deps.pulsarUrl}${PERSON_GATEWAY_PATH}`, {
    method: "POST",
    headers: {
      authorization: pulsarAuthorization(pulsarToken),
      "content-type": request.headers.get("content-type") ?? "application/json",
      ...(platform ? { [SPACE_HEADER]: platform.business } : {}),
      ...(request.headers.get("idempotency-key") ? { "idempotency-key": request.headers.get("idempotency-key")! } : {}),
    },
    body,
  });
  return new Response(await res.text(), {
    status: res.status,
    headers: { "content-type": res.headers.get("content-type") ?? "application/json" },
  });
}
