import { describe, expect, it } from "vitest";
import { forgetGoneChats, goneChats, parseKept } from "./chat-memory-forget.js";

type Call = { site: string; path: string; body: Record<string, unknown> };

/** Businesses by tenant with what their Pulsar keeps; `threads` are the engine's chats that have a summary. */
function setUp(options: {
  pulsars: Record<string, Array<{ chat: string; round: number | null }> | Error | Record<string, unknown>>;
  threads: Record<string, number>;
}) {
  const calls: Call[] = [];
  const query = async (sql: string, p: unknown[] = []): Promise<unknown[]> => {
    if (sql.startsWith("SELECT tenant, org_id")) return Object.keys(options.pulsars).sort().map((tenant) => ({ tenant, org: `org-${tenant}` }));
    if (sql.startsWith("SELECT p.url, t.site")) {
      const tenant = String(p[0]).replace("org-", "");
      return tenant === "nowhere" ? [] : [{ url: `http://${tenant}:8001`, site: `${tenant}.usesticks.com` }];
    }
    if (sql.includes("FROM threads")) return (p[0] as string[]).filter((id) => id in options.threads).map((id) => ({ id, round: options.threads[id] }));
    return [];
  };
  const call = async (target: unknown, path: string, body: Record<string, unknown>) => {
    const { site } = target as { site: string };
    calls.push({ site, path, body });
    const has = options.pulsars[site.split(".")[0]!]!;
    if (has instanceof Error) throw has;
    if (!Array.isArray(has)) return has;
    return path === "/engram/chats" ? { ok: true, chats: has } : { ok: true, forgotten: (body.chats as string[]).length };
  };
  const forgets = () => calls.filter((c) => c.path === "/engram/forget");
  return { deps: { query, secret: "s", call }, calls, forgets };
}

describe("what a chat came to goes with the chat", () => {
  it("a chat that is gone, or that was emptied since, is forgotten; one that is here stays", async () => {
    const s = setUp({
      pulsars: { acme: [{ chat: "here", round: 2 }, { chat: "gone", round: 0 }, { chat: "emptied", round: 1 }, { chat: "old", round: null }] },
      threads: { here: 2, emptied: 2, old: 5 },
    });
    expect(await forgetGoneChats(s.deps)).toEqual({ forgotten: 2, failed: [] });
    expect(s.forgets()).toEqual([{ site: "acme.usesticks.com", path: "/engram/forget", body: { tenant: "acme", chats: ["gone", "emptied"] } }]);
  });

  it("each business is asked at its own Pulsar, by its own name, and nothing is sent when nothing is gone", async () => {
    const s = setUp({ pulsars: { acme: [{ chat: "a", round: 0 }], globex: [{ chat: "g", round: 0 }] }, threads: { a: 0 } });
    expect((await forgetGoneChats(s.deps)).forgotten).toBe(1);
    expect(s.forgets()).toEqual([{ site: "globex.usesticks.com", path: "/engram/forget", body: { tenant: "globex", chats: ["g"] } }]);
  });

  it("a Pulsar that is down or refuses is named, and the others go on; an older one or one without the business is passed by", async () => {
    const s = setUp({
      pulsars: {
        acme: new Error("connect ECONNREFUSED"), beta: { ok: false, reason: "service_unavailable" }, delta: { ok: false, reason: "not_found" },
        eta: { ok: false, reason: "unknown_site" }, globex: [{ chat: "g", round: 0 }], nowhere: [{ chat: "n", round: 0 }],
      },
      threads: {},
    });
    expect(await forgetGoneChats(s.deps)).toEqual({
      forgotten: 1,
      failed: [{ tenant: "acme", reason: "connect ECONNREFUSED" }, { tenant: "beta", reason: "service_unavailable" }],
    });
    expect(s.calls.some((c) => c.site.startsWith("nowhere"))).toBe(false);
  });

  it("when the engine can't read its own chats, nothing is forgotten", async () => {
    const s = setUp({ pulsars: { acme: [{ chat: "a", round: 0 }] }, threads: { a: 0 } });
    const query = async (sql: string, p?: unknown[]) => {
      if (sql.includes("FROM threads")) throw new Error("the database is starting up");
      return s.deps.query(sql, p);
    };
    expect(await forgetGoneChats({ ...s.deps, query })).toEqual({ forgotten: 0, failed: [{ tenant: "acme", reason: "the database is starting up" }] });
    expect(s.forgets()).toEqual([]);
  });

  it("many chats go in several calls", async () => {
    const s = setUp({ pulsars: { acme: Array.from({ length: 1001 }, (_, i) => ({ chat: `c${i}`, round: 0 })) }, threads: {} });
    expect((await forgetGoneChats(s.deps)).forgotten).toBe(1001);
    expect(s.forgets().map((c) => (c.body.chats as string[]).length)).toEqual([500, 500, 1]);
  });

  it("an engine with one business and its own socket asks there", async () => {
    const seen: unknown[] = [];
    const call = async (target: unknown, path: string, body: Record<string, unknown>) => {
      seen.push(target, body.tenant);
      return path === "/engram/chats" ? { ok: true, chats: [] } : { ok: true };
    };
    await forgetGoneChats({ query: async () => [], secret: "s", fallback: { socketPath: "/run/pulsar.sock", tenant: "t1" }, call });
    expect(seen).toEqual([{ socketPath: "/run/pulsar.sock" }, "t1"]);
  });

  it("an answer that is not a list names nobody", async () => {
    for (const answer of [{}, { ok: true }, { ok: false, chats: [{ chat: "a" }] }, { ok: true, chats: "a" }]) expect(parseKept(answer)).toBeUndefined();
    expect(parseKept({ ok: true, chats: [null, { chat: "" }, { chat: 7 }, { chat: "a", round: "1" }, { chat: "b", round: 1 }] })).toEqual([
      { chat: "a", round: null },
      { chat: "b", round: 1 },
    ]);
    expect(await goneChats(async () => { throw new Error("not asked"); }, [])).toEqual([]);
  });
});
