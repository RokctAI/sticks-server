import { describe, expect, it } from "vitest";
import { toolRequiresApproval, toolResultTaintsRun } from "../../../packages/core/src/runs/action-approval.ts";
import { type FirstNumberDeps, firstNumberNote, firstNumberRefusal, PAPERS, paperOf, setFirstNumber, stillOpen, stillOpenLook, typedIn } from "./first-number.js";
import { stickToolRequest } from "./stick-tools.js";

// Agent queue item 1080: a business's first quote or invoice gets the number its owner chooses. Built by Claude Duet, 2026-12-26.
const INVOICE = paperOf("Sales Invoice")!;

function world(answer: unknown = { number: "INV-1042" }, said: string[] = ["go on from INV-1042 please"]) {
  const calls: Array<{ as: string; cmd: string; payload: Record<string, unknown> }> = [];
  const deps: FirstNumberDeps = {
    typed: async (thread, stick) => (thread === "chat" && stick === "sales" ? said : []),
    gateway: async (_stick, as) => async (cmd, payload) => {
      calls.push({ as, cmd, payload });
      return answer;
    },
  };
  const set = (body: Record<string, unknown>, who: string | undefined = "thandi@shop.test", thread = "chat") => setFirstNumber(deps, "sales", thread, who, body);
  return { deps, calls, set };
}

describe("the number of a business's first paper (agent queue item 1080)", () => {
  it("saves the number the person typed, as that person", async () => {
    const w = world();
    expect(await w.set({ paper: "invoice", number: " INV-1042 " })).toMatchObject({ status: 200, body: { number: "INV-1042" } });
    expect(w.calls).toEqual([{ as: "thandi@shop.test", cmd: "api.erp.numbers.start", payload: { kind: "invoices", number: "INV-1042" } }]);
  });

  it("starts at 1 without a number", async () => {
    const w = world({ number: "QUO-0001" });
    expect(await w.set({ paper: "quote" })).toMatchObject({ status: 200, body: { number: "QUO-0001" } });
    expect(w.calls[0]!.payload).toEqual({ kind: "quotes" });
  });

  it("refuses a number nobody typed in this chat, a run nobody asked for, and another paper", async () => {
    const w = world();
    for (const r of [
      await w.set({ paper: "invoice", number: "INV-1043" }),
      await w.set({ paper: "invoice", number: "INV-104" }),
      await w.set({ paper: "invoice", number: "INV-1042" }, "thandi@shop.test", "another chat"),
      await w.set({ paper: "invoice", number: "INV-1042" }, ""),
      await w.set({ paper: "salary" }),
      await w.set({ paper: "invoice", number: 1042 }),
    ]) {
      expect(r.status).toBeGreaterThanOrEqual(400);
      expect(r.body.error).toMatch(/Nothing was changed\.$/);
    }
    expect(w.calls).toEqual([]);
  });

  it("passes on why Pulsar did not save it", async () => {
    const r = await world({ problem: "INV-1042 is used already." }).set({ paper: "invoice", number: "INV-1042" });
    expect(r).toEqual({ status: 400, body: { error: "INV-1042 is used already. Nothing was changed." } });
    expect((await world({ status: "error", message: "HTTP 403" }).set({ paper: "invoice" })).status).toBe(400);
  });

  it("reads a typed number only where it stands on its own", () => {
    expect(typedIn(["the next is inv-1042."], "INV-1042")).toBe(true);
    expect(typedIn(["1042"], "1042")).toBe(true);
    expect(typedIn(["INV-10422 and 11042"], "1042")).toBe(false);
    expect(typedIn(["INV-10422, then INV-1042"], "INV-1042")).toBe(true);
    expect(typedIn([], "1")).toBe(false);
  });

  it("knows which papers wait, and nothing waits on a server without the call", async () => {
    expect(await stillOpen(async () => ({ kinds: ["invoices", "something"] }))).toEqual([INVOICE]);
    expect(await stillOpen(async () => ({ status: "error", message: "HTTP 404" }))).toEqual([]);
    expect(await stillOpen(async () => { throw new Error("down"); })).toEqual([]);
  });

  it("asks Pulsar now and then, for each person apart", async () => {
    let at = 0, asked = 0, kinds = ["invoices"];
    const look = stillOpenLook(async () => async () => { asked++; return { kinds }; }, () => at);
    await look("sales", "thandi");
    await look("sales", "Thandi");
    expect(asked).toBe(1);
    await look("sales", "anna");
    expect(asked).toBe(2);
    at = 6 * 60_000;
    kinds = [];
    expect(await look("sales", "thandi")).toEqual([]);
    at = 60 * 60_000;
    await look("sales", "thandi");
    expect(asked).toBe(3);
  });

  it("tells the Stick to ask, and says nothing when nothing waits", () => {
    expect(firstNumberNote([])).toBeUndefined();
    expect(firstNumberNote([INVOICE])).toContain('"Go on from my old numbers"');
    expect(firstNumberRefusal(INVOICE)).toContain("Nothing was made.");
    expect(paperOf("Customer")).toBeUndefined();
  });

  it("is a tool of every Stick that asks no approval of its own", () => {
    const r = stickToolRequest("set_first_number", { paper: "invoice", number: "INV-1042" }, { stickId: "sales", threadId: "chat" }, new Set());
    expect(r).toMatchObject({ method: "POST", path: "/internal/first-number", body: { paper: "invoice", number: "INV-1042", stick_id: "sales" } });
    expect(PAPERS.map((p) => p.name)).toContain("purchase order");
    expect(toolRequiresApproval("set_first_number", false)).toBe(false);
    expect(toolResultTaintsRun("set_first_number")).toBe(false);
  });
});
