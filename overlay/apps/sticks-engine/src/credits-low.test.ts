import { describe, expect, it } from "vitest";
import { clearLowMarker, earlySummaryDeps, payingOrg, summariseOnceWhenLow, type ChatWindow } from "./credits-low.js";
import { runEndOfDay, type EndOfDayDeps } from "./end-of-day.js";
import type { CreditsTransport } from "./pulsar-credits.js";

/** The marker table: one row for each business. */
function db() {
  const marked = new Set<string>();
  return async (sql: string, v: unknown[] = []) => {
    if (sql.startsWith("INSERT INTO sticks_credit_low_org")) {
      if (marked.has(String(v[0]))) return [];
      marked.add(String(v[0]));
      return [{ org: v[0] }];
    }
    if (sql === "DELETE FROM sticks_credit_low_org") marked.clear();
    if (sql.startsWith("DELETE FROM sticks_credit_low_org WHERE org")) marked.delete(String(v[0]));
    return [];
  };
}
const pulsar = (low: boolean | "down" | "no wallet"): CreditsTransport => ({
  call: async () => {
    if (low === "down") throw new Error("socket closed");
    if (low === "no wallet") return { ok: false, reason: "service_unavailable" };
    return { ok: true, low };
  },
});

describe("summary once per low event, for each business", () => {
  it("fires once while low, and again after that business's own renewal", async () => {
    const query = db();
    const runs: string[] = [];
    const summarise = async (org: string) => void runs.push(org);
    expect(await summariseOnceWhenLow(pulsar(true), query, "acme", summarise)).toBe(true);
    expect(await summariseOnceWhenLow(pulsar(true), query, "acme", summarise)).toBe(false);
    // Another business that is low has a low event of its own, and its renewal is not Acme's.
    expect(await summariseOnceWhenLow(pulsar(true), query, "globex", summarise)).toBe(true);
    await clearLowMarker(query, "globex");
    expect(await summariseOnceWhenLow(pulsar(true), query, "acme", summarise)).toBe(false);
    await clearLowMarker(query, "acme");
    expect(await summariseOnceWhenLow(pulsar(true), query, "acme", summarise)).toBe(true);
    expect(runs).toEqual(["acme", "globex", "acme"]);
  });

  it("a renewal without a business (a bundled engine) clears the one there is", async () => {
    const query = db();
    const summarise = async () => undefined;
    expect(await summariseOnceWhenLow(pulsar(true), query, "acme", summarise)).toBe(true);
    await clearLowMarker(query);
    expect(await summariseOnceWhenLow(pulsar(true), query, "acme", summarise)).toBe(true);
  });

  it("does nothing when not low, without a wallet, or when Pulsar does not answer", async () => {
    const query = db();
    let runs = 0;
    const summarise = async () => void (runs += 1);
    for (const answer of [false, "down", "no wallet"] as const) expect(await summariseOnceWhenLow(pulsar(answer), query, "acme", summarise)).toBe(false);
    expect(runs).toBe(0);
  });

  it("a summary that could not start is tried again after the next run", async () => {
    const query = db();
    await expect(summariseOnceWhenLow(pulsar(true), query, "acme", async () => Promise.reject(new Error("database busy")))).rejects.toThrow("database busy");
    expect(await summariseOnceWhenLow(pulsar(true), query, "acme", async () => undefined)).toBe(true);
  });
});

describe("whose credits a run uses", () => {
  const spaces: Record<string, string> = { "s-acme": "acme", "s-lesson": "lesson-host" };
  const query = async (sql: string, v: unknown[] = []) => {
    if (sql.includes("FROM spaces WHERE id")) return spaces[String(v[0])] ? [{ org: spaces[String(v[0])] }] : [];
    if (sql.includes("FROM sticks_lesson_runs")) return v[0] === "lesson-host" ? [{ org: "school" }] : [];
    return [];
  };
  it("its own business's, the school's for a live lesson, and nobody's for a space that is gone", async () => {
    expect(await payingOrg(query, "s-acme")).toBe("acme");
    expect(await payingOrg(query, "s-lesson")).toBe("school");
    expect(await payingOrg(query, "s-gone")).toBeUndefined();
  });
});

describe("the early summary leaves the chats as they are", () => {
  /** Two chats whose cursor the summary moves to the end, as upstream's compactHistory does. */
  function fake() {
    const windows: Record<string, ChatWindow> = { t1: { upToSeq: null, generation: 0 }, t2: { upToSeq: 40, generation: 2 } };
    const written: string[] = [];
    const endOfDay: EndOfDayDeps = {
      activeChats: async () => [{ id: "t1" }, { id: "t2" }, { id: "somebody else's" }],
      summarise: async (id) => {
        windows[id] = { ...windows[id]!, upToSeq: 99 };
        return `summary of ${id}`;
      },
      remember: async ({ chatId, facts }) => void written.push(`${chatId}: ${facts}`),
      clearWorkingContext: async () => undefined,
    };
    const deps = earlySummaryDeps(endOfDay, {
      active: async () => [{ id: "t1" }, { id: "t2" }],
      window: async (id) => ({ ...windows[id]! }),
      putBack: async (id, now, before) => {
        expect(windows[id]).toEqual(now);
        windows[id] = before;
      },
    });
    return { windows, written, endOfDay, deps };
  }

  it("writes this business's chats away and puts each chat's messages back", async () => {
    const f = fake();
    const r = await runEndOfDay("2026-12-26", f.deps);
    expect(r).toEqual({ day: "2026-12-26", remembered: ["t1", "t2"], failed: [] });
    expect(f.written).toEqual(["t1: summary of t1", "t2: summary of t2"]);
    expect(f.windows).toEqual({ t1: { upToSeq: null, generation: 0 }, t2: { upToSeq: 40, generation: 2 } });
  });

  it("also when the summary stops halfway, and never over a chat that was cleared meanwhile", async () => {
    const f = fake();
    const summarise = f.endOfDay.summarise;
    const deps = earlySummaryDeps(
      {
        ...f.endOfDay,
        summarise: async (id, day) => {
          await summarise(id, day);
          if (id === "t2") f.windows.t2 = { upToSeq: 120, generation: 3 };
          else throw new Error("gateway 402");
          return "summary";
        },
      },
      { active: f.deps.activeChats, window: async (id) => ({ ...f.windows[id]! }), putBack: async (id, _now, before) => void (f.windows[id] = before) },
    );
    expect((await runEndOfDay("2026-12-26", deps)).failed).toEqual([{ chatId: "t1", step: "summarise", message: "gateway 402" }]);
    expect(f.windows).toEqual({ t1: { upToSeq: null, generation: 0 }, t2: { upToSeq: 120, generation: 3 } });
  });
});
