import { describe, expect, it } from "vitest";
import type { BusinessChief } from "./business-chiefs.js";
import { DONT_MENTION, EQUITY_CARD, equityAskText, equityPrompt, NOTHING_GOES_OUT, suggestEquity, withdrawClosedEquity } from "./equity-asks.js";
import { answerTenderAsk, type TenderAskDeps, type TenderDetails } from "./tender-asks.js";

// Ray 2026-12-24, "Yes, build equity": rarely, only when the owner is open to investors, only when nothing else brings
// the money, and nothing to an investor without the owner's yes. The businesses here are made up.
const CHIEF: BusinessChief = { id: "chief", spaceId: "sp1", userId: "owner", org: "org1" };
const STICK = { id: "sales", org: "org1" };
const NEED = { purpose: "A second bottling line", amount: 4_000_000, field: "manufacturing", from_tenders: 0, from_grants: 500_000, from_loan: 1_000_000 };
const OFFER = {
  title: "A second bottling line",
  amount: "R2.5 million",
  short: "R2.5 million",
  funders: [{ name: "Industrial Development Corporation", short: "IDC", asks: ["Sales and a plan that pays"] }, { name: "Business Partners", asks: [] }],
  fit: ["12 months of sales in your books"],
};

type Ask = { bot_id: string; kind: string; slug: string; run_id: string; message_id: string; answer: string | null };

function fake(check: () => unknown = () => ({ status: "fits", slug: "bottling-line", offer: OFFER }), opts: { allowed?: boolean; chiefs?: BusinessChief[]; answer?: unknown } = {}) {
  const asks: Ask[] = [];
  const posted: Array<{ to: string; text: string; detail: string; tender?: TenderDetails; card?: unknown }> = [];
  const notes: string[] = [];
  const started: string[] = [];
  const withdrawn: string[] = [];
  const calls: Array<[string, string, Record<string, unknown>]> = [];
  const state = { open: true as unknown };
  const query = async (text: string, v: unknown[] = []) => {
    if (text.startsWith("CREATE TABLE")) return [];
    if (text.startsWith(`SELECT s."organizationId"`)) return [CHIEF, STICK].filter((b) => b.id === v[0]).map((b) => ({ org: b.org }));
    if (text.includes("a.kind = 'equity' AND a.answer IS NULL")) return asks.filter((a) => a.answer === null && (v[0] === null || v[0] === "org1"));
    if (text.startsWith("INSERT INTO sticks_tender_asks")) {
      asks.push({ bot_id: v[0] as string, kind: v[1] as string, slug: v[2] as string, run_id: v[3] as string, message_id: v[4] as string, answer: null });
      return [];
    }
    if (text.startsWith("DELETE FROM sticks_tender_asks")) {
      const i = asks.findIndex((a) => a.run_id === v[0] && a.message_id === v[1] && a.answer === null);
      return i < 0 ? [] : asks.splice(i, 1);
    }
    if (text.startsWith("SELECT a.bot_id, a.run_id, a.message_id, a.answer")) return asks.filter((a) => a.kind === v[1] && a.slug === v[2]);
    if (text.startsWith("UPDATE sticks_tender_asks")) {
      const a = asks.find((x) => x.run_id === v[0] && x.message_id === v[1] && x.answer === null);
      if (!a) return [];
      a.answer = v[2] as string;
      return [1];
    }
    if (text.includes("FROM sticks_tender_asks a JOIN bots")) return asks.filter((a) => a.run_id === v[0] && a.message_id === v[1]).map((a) => ({ ...a, space_id: "sp1", user_id: "owner", org: "org1" }));
    throw new Error(`unexpected query: ${text}`);
  };
  const deps: TenderAskDeps = {
    query,
    chiefs: async () => opts.chiefs ?? [CHIEF],
    businessName: async () => "Made-up Water",
    allowed: async () => opts.allowed ?? true,
    pulsar: async (bot, cmd, payload) => {
      calls.push([bot, cmd.replace("api.sticks.tenders.", ""), payload]);
      if (cmd.endsWith("equity_check")) return check();
      if (cmd.endsWith("equity_get")) {
        if (state.open instanceof Error) throw state.open;
        return { open: state.open };
      }
      if (cmd.endsWith("equity_answer")) {
        if (opts.answer instanceof Error) throw opts.answer;
        return opts.answer ?? { status: "accepted", project: { name: "PROJ-1", title: "Get ready for investors", funders: [] } };
      }
      return { status: "ok" };
    },
    pulsarForOwner: async () => ({ briefings: [] }),
    localNow: () => "2026-12-25T09:00",
    postAsk: async (lead, text, detail, tender, card) => {
      posted.push({ to: lead.id, text, detail, tender, card });
      return { runId: `run${posted.length}`, messageId: `msg${posted.length}` };
    },
    postNote: async (_lead, text) => void notes.push(text),
    closeAsk: async () => {},
    copyAsk: async () => undefined,
    withdrawAsk: async (a) => void withdrawn.push(a.runId),
    startStick: async (_lead, prompt) => void started.push(prompt),
  };
  const answer = (value: string, by = "owner") => answerTenderAsk(deps, { spaceId: "sp1", runId: "run1", messageId: "msg1", answeredByUserId: by, answer: value });
  return { deps, asks, posted, notes, started, withdrawn, calls, state, answer };
}

describe("investors, suggested rarely (Ray 2026-12-24)", () => {
  it("a need that fits gives the owner one card, at the chief, whichever Stick asked", async () => {
    const f = fake();
    const got = await suggestEquity(f.deps, "sales", { ...NEED, open: true, slug: "mine" });
    expect(got.status).toBe("asked");
    expect(f.posted).toHaveLength(1);
    expect(f.posted[0]).toMatchObject({ to: "chief", card: EQUITY_CARD, tender: { kind: "equity", value: "R2.5 million", business: "Made-up Water", issuer: "IDC, Business Partners" } });
    // Only the need goes to Pulsar, as the chief; a Stick can't say the switch is on.
    expect(f.calls[0]).toEqual(["chief", "equity_check", NEED]);
    expect(f.calls[1]).toEqual(["chief", "equity_shown", { slug: "bottling-line" }]);
  });

  it("every no of Pulsar's stays with the Stick: no card, and it is told not to bring investors up", async () => {
    for (const why of ["The owner isn't open to investors.", "The books have too few months of sales.", "A grant and a loan can bring this."]) {
      const f = fake(() => ({ status: "no", why }));
      expect(await suggestEquity(f.deps, "sales", NEED)).toEqual({ status: "no", why, note: DONT_MENTION });
      expect(f.posted).toEqual([]);
      expect(f.asks).toEqual([]);
    }
  });

  it("no chief, no plan for it, a Stick nobody knows or an answer that makes no sense: no card", async () => {
    for (const f of [fake(undefined, { chiefs: [] }), fake(undefined, { allowed: false }), fake(() => undefined), fake(() => ({ status: "fits" })), fake(() => ({ status: "error", message: "field is not known" }))]) {
      expect((await suggestEquity(f.deps, "sales", NEED)).status).toBe("no");
      expect(f.posted).toEqual([]);
    }
    const f = fake();
    expect((await suggestEquity(f.deps, "stranger", NEED)).status).toBe("no");
    expect(f.calls).toEqual([]);
  });

  it("two Sticks at the same moment make one card, and an open card is enough", async () => {
    const f = fake();
    const both = await Promise.all([suggestEquity(f.deps, "sales", NEED), suggestEquity(f.deps, "chief", NEED)]);
    expect(both.map((x) => x.status).sort()).toEqual(["asked", "no"]);
    expect((await suggestEquity(f.deps, "sales", NEED)).status).toBe("no");
    expect(f.posted).toHaveLength(1);
  });

  it("a check that fails is no yes, and the next Stick can still ask", async () => {
    let first = true;
    const f = fake(() => {
      if (!first) return { status: "fits", slug: "x", offer: OFFER };
      first = false;
      throw new Error("Pulsar is away");
    });
    await expect(suggestEquity(f.deps, "sales", NEED)).rejects.toThrow("away");
    expect(f.posted).toEqual([]);
    expect((await suggestEquity(f.deps, "sales", NEED)).status).toBe("asked");
  });

  it("the card says what an investor is, what it costs him and that nothing goes out", () => {
    const { text, detail, tender } = equityAskText(OFFER, "Made-up Water");
    expect(text).toBe("An investor could fit Made-up Water here: A second bottling line, R2.5 million. They'd get a share of the business. Shall I help you get ready?");
    expect(tender.summary).toContain("you own less");
    expect(tender.onAccept).toContain(NOTHING_GOES_OUT);
    expect(detail).toContain(NOTHING_GOES_OUT);
    expect(tender.requirements).toEqual(["Industrial Development Corporation: sales and a plan that pays", "Business Partners"]);
    expect(tender.closes).toBe("");
    expect(tender.missing).toEqual([]);
  });

  it("yes starts the chief on getting ready, and tells it to approach nobody", async () => {
    const f = fake();
    await suggestEquity(f.deps, "sales", NEED);
    expect(await f.answer("accept")).toBe(true);
    expect(f.calls.at(-1)).toEqual(["chief", "equity_answer", { slug: "bottling-line", answer: "accept" }]);
    expect(f.started).toHaveLength(1);
    expect(f.started[0]).toContain("not to approaching anybody");
    expect(f.started[0]).toContain("PROJ-1");
    expect(f.notes).toEqual([]);
    // A second tap does nothing more.
    await f.answer("accept");
    expect(f.started).toHaveLength(1);
  });

  it("not now starts nothing", async () => {
    const f = fake();
    await suggestEquity(f.deps, "sales", NEED);
    await f.answer("decline");
    expect(f.calls.at(-1)).toEqual(["chief", "equity_answer", { slug: "bottling-line", answer: "decline" }]);
    expect(f.started).toEqual([]);
    expect(f.notes).toEqual([]);
  });

  it("somebody who isn't the owner can't say yes", async () => {
    const f = fake();
    await suggestEquity(f.deps, "sales", NEED);
    await f.answer("accept", "colleague");
    expect(f.started).toEqual([]);
    expect(f.asks[0]!.answer).toBe(null);
  });

  it("switched off since, or Pulsar away: a yes starts nothing and the owner reads why", async () => {
    for (const answer of [{ status: "closed" }, new Error("away")]) {
      const f = fake(undefined, { answer });
      await suggestEquity(f.deps, "sales", NEED);
      await f.answer("accept");
      expect(f.started).toEqual([]);
      expect(f.notes).toEqual([expect.stringContaining("Open to investors")]);
    }
  });

  it("switching it off takes the open card back; an error or a switch that is on leaves it", async () => {
    const f = fake();
    await suggestEquity(f.deps, "sales", NEED);
    expect(await withdrawClosedEquity(f.deps)).toBe(0);
    f.state.open = new Error("away");
    expect(await withdrawClosedEquity(f.deps)).toBe(0);
    f.state.open = false;
    expect(await withdrawClosedEquity(f.deps)).toBe(1);
    expect(f.withdrawn).toEqual(["run1"]);
    expect(f.asks).toEqual([]);
  });

  it("the work after a yes never names a price for a share", () => {
    const prompt = equityPrompt(null);
    expect(prompt).toContain("could not open a project");
    expect(prompt).toContain("never say what a share is worth");
    expect(prompt).toContain("Never offer shares in public");
  });
});
