import { describe, expect, it } from "vitest";
import type { BrowserProvider } from "../../../packages/adapter-kit/src/index.ts";
import { LOCKED, lockTenderSubmit, portalOf, TenderSubmitLock, UNLOCK_MS } from "./tender-submit-lock.js";

const computer = { botId: "tumi", id: "c1" } as never;
const ctx = {} as never;

function fakeBrowser(url: string) {
  const acted: unknown[] = [];
  const page = {
    url,
    title: "Bid",
    tree: "",
    elements: [
      { ref: "e1", role: "button", name: "Next" },
      { ref: "e2", role: "button", name: "Submit bid" },
    ],
  };
  const b = {
    describe: () => ({}) as never,
    navigate: async () => ({}) as never,
    snapshot: async () => page,
    act: async (_c: unknown, request: unknown) => {
      acted.push(request);
      return { ok: true, completed: 1, ...page };
    },
  } as unknown as BrowserProvider;
  return { b, acted };
}

describe("tender submit lock (Ray 2026-12-06: owner only)", () => {
  it("knows the portals", () => {
    expect(portalOf("https://www.etenders.gov.za/Home/Bid", ["etenders.gov.za"])).toBe("etenders.gov.za");
    expect(portalOf("https://example.com", ["etenders.gov.za"])).toBeUndefined();
  });

  it("lets ordinary clicks through and refuses Submit until the owner approves, once", async () => {
    let now = 1_000;
    const lock = new TenderSubmitLock(() => now);
    const { b, acted } = fakeBrowser("https://www.etenders.gov.za/bid/42");
    const w = lockTenderSubmit(b, lock, ["etenders.gov.za"]);
    await w.snapshot(computer, {}, ctx);

    expect((await w.act(computer, { actions: [{ kind: "click", ref: "e1" }] }, ctx)).ok).toBe(true);
    const refused = await w.act(computer, { actions: [{ kind: "click", ref: "e2" }] }, ctx);
    expect(refused.ok).toBe(false);
    expect(refused.error).toBe(LOCKED);
    expect(acted).toHaveLength(1);

    lock.unlock("tumi", "etenders.gov.za");
    expect((await w.act(computer, { actions: [{ kind: "click", ref: "e2" }] }, ctx)).ok).toBe(true);
    // Used up: a second Submit needs a new yes.
    expect((await w.act(computer, { actions: [{ kind: "click", ref: "e2" }] }, ctx)).ok).toBe(false);

    // An approval that ran out does not count.
    lock.unlock("tumi", "etenders.gov.za");
    now += UNLOCK_MS + 1;
    expect((await w.act(computer, { actions: [{ kind: "click", ref: "e2" }] }, ctx)).ok).toBe(false);
  });

  it("refuses an unseen element on a portal, and leaves other sites alone", async () => {
    const lock = new TenderSubmitLock();
    const portal = fakeBrowser("https://etenders.gov.za/x");
    const w = lockTenderSubmit(portal.b, lock, ["etenders.gov.za"]);
    await w.snapshot(computer, {}, ctx);
    expect((await w.act(computer, { actions: [{ kind: "click", ref: "e99" }] }, ctx)).ok).toBe(false);

    const other = fakeBrowser("https://shop.example/checkout");
    const w2 = lockTenderSubmit(other.b, new TenderSubmitLock(), ["etenders.gov.za"]);
    await w2.snapshot(computer, {}, ctx);
    expect((await w2.act(computer, { actions: [{ kind: "click", ref: "e2" }] }, ctx)).ok).toBe(true);
  });
});
