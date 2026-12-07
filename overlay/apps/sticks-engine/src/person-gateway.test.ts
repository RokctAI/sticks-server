import { describe, expect, it } from "vitest";
import { personGateway, pulsarAuthorization, PERSON_GATEWAY_PATH, type PersonGatewayDeps } from "./person-gateway.js";

type Sent = { url: string; site: string | undefined; init: { method?: string; headers?: Record<string, string>; body?: string } };

function deps(over: Partial<PersonGatewayDeps> & { live?: boolean; site?: string; shared?: boolean } = {}) {
  const sent: Sent[] = [];
  const d: PersonGatewayDeps = {
    query: async () => (over.live === false ? [] : [{ "?column?": 1 }]),
    pulsarUrl: "http://pulsar:8000",
    siteForSession: async () => over.site,
    sharedTenants: async () => over.shared ?? false,
    fetchForSite: (site) => async (url, init) => {
      sent.push({ url, site, init });
      return new Response(JSON.stringify({ message: { ok: true } }), { status: 200, headers: { "content-type": "application/json" } });
    },
    ...over,
  };
  return { d, sent };
}

const call = (headers: Record<string, string>, body = { cmd: "api.connectors.email.status" }) =>
  new Request(`https://engine.example${PERSON_GATEWAY_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

describe("person gateway", () => {
  it("forwards the call unchanged to the person's site with their own token", async () => {
    const { d, sent } = deps({ site: "acme.rokct.ai" });
    const res = await personGateway(call({ authorization: "Bearer sess", "x-pulsar-token": "abc" }, { cmd: "productivity.list_tasks", payload: { a: 1 } } as never), d);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ message: { ok: true } });
    expect(sent).toHaveLength(1);
    const [first] = sent as [Sent];
    expect(first.url).toBe(`http://pulsar:8000${PERSON_GATEWAY_PATH}`);
    expect(first.site).toBe("acme.rokct.ai");
    expect(first.init.headers?.authorization).toBe("Bearer abc");
    expect(JSON.parse(first.init.body!)).toEqual({ cmd: "productivity.list_tasks", payload: { a: 1 } });
  });

  it("refuses without a live session or without the person's Pulsar token", async () => {
    for (const [headers, live] of [
      [{ "x-pulsar-token": "abc" }, true],
      [{ authorization: "Bearer sess" }, true],
      [{ authorization: "Bearer gone", "x-pulsar-token": "abc" }, false],
    ] as const) {
      const { d, sent } = deps({ live });
      const res = await personGateway(call(headers), d);
      expect(res.status).toBe(401);
      expect(sent).toHaveLength(0);
    }
  });

  it("refuses a person with no known tenant on a shared docker", async () => {
    const { d, sent } = deps({ shared: true });
    const res = await personGateway(call({ authorization: "Bearer sess", "x-pulsar-token": "abc" }), d);
    expect(res.status).toBe(503);
    expect(sent).toHaveLength(0);
  });

  it("only takes POST", async () => {
    const { d } = deps();
    const res = await personGateway(new Request(`https://engine.example${PERSON_GATEWAY_PATH}`, { headers: { authorization: "Bearer s", "x-pulsar-token": "a" } }), d);
    expect(res.status).toBe(405);
  });

  it("keeps a token that names its scheme", () => {
    expect(pulsarAuthorization("token k:s")).toBe("token k:s");
    expect(pulsarAuthorization("Bearer x")).toBe("Bearer x");
    expect(pulsarAuthorization("x")).toBe("Bearer x");
  });
});
