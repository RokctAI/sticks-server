import { describe, expect, it } from "vitest";
import { answerTenderAsk, moreLine, optionLabel, raiseTenderAsks, type TenderAskDeps, tenderAskText } from "./tender-asks.js";

const LEAD = { id: "bot1", spaceId: "sp1", userId: "owner" };

function fake(matches: Record<string, Array<Record<string, unknown>>>, allowed = true) {
  const asks: Array<{ bot_id: string; kind: string; slug: string; run_id: string; message_id: string; answer: string | null }> = [];
  const rounds = new Map<string, { round_day: string | null; urgent_day: string | null }>();
  const posted: string[] = [];
  const notes: string[] = [];
  const lists: Array<{ text: string; options: Array<{ id: string; label: string }> }> = [];
  const closed: string[] = [];
  const started: string[] = [];
  const pulsarCalls: Array<[string, Record<string, unknown>]> = [];
  let n = 0;
  const query = async (text: string, v: unknown[] = []) => {
    if (text.startsWith("CREATE TABLE")) return [];
    if (text.startsWith("SELECT round_day")) return rounds.has(v[0] as string) ? [rounds.get(v[0] as string)] : [];
    if (text.startsWith("INSERT INTO sticks_tender_rounds")) {
      const col = text.includes("(bot_id, round_day)") ? "round_day" : "urgent_day";
      const row = rounds.get(v[0] as string) ?? { round_day: null, urgent_day: null };
      rounds.set(v[0] as string, { ...row, [col]: v[1] as string });
      return [];
    }
    if (text.startsWith("SELECT 1 FROM sticks_tender_asks")) return asks.filter((a) => a.bot_id === v[0] && a.kind === v[1] && a.slug === v[2]);
    if (text.startsWith("INSERT INTO sticks_tender_asks")) {
      asks.push({ bot_id: v[0] as string, kind: v[1] as string, slug: v[2] as string, run_id: v[3] as string, message_id: v[4] as string, answer: null });
      return [];
    }
    if (text.includes("FROM sticks_tender_asks a JOIN bots")) {
      return asks
        .filter((a) => a.run_id === v[0] && a.message_id === v[1])
        .map((a) => ({ ...a, space_id: LEAD.spaceId, user_id: LEAD.userId }));
    }
    if (text.startsWith("UPDATE sticks_tender_asks")) {
      const a = asks.find((x) => x.run_id === v[0] && x.message_id === v[1] && x.answer === null);
      if (!a) return [];
      a.answer = v[2] as string;
      return [1];
    }
    throw new Error(`unexpected query: ${text}`);
  };
  const deps: TenderAskDeps = {
    query,
    leads: async () => [LEAD],
    allowed: async () => allowed,
    pulsar: async (_bot, cmd, payload) => {
      pulsarCalls.push([cmd, payload]);
      if (cmd === "api.sticks.tenders.matches") return { matches: matches[payload.kind as string] ?? [] };
      return { status: "accepted", project: { title: "Build a hall" } };
    },
    postAsk: async (_lead, text) => {
      posted.push(text);
      n++;
      return { runId: `run${n}`, messageId: `msg${n}` };
    },
    postNote: async () => {
      throw new Error("tender lines are owner-only");
    },
    postOwnerNote: async (_lead, text) => {
      notes.push(text);
    },
    postList: async (_lead, text, options) => {
      lists.push({ text, options });
      n++;
      return { runId: `run${n}`, messageId: `msg${n}` };
    },
    closeAsk: async (a) => {
      closed.push(`${a.runId}:${a.answer}`);
    },
    startStick: async (_lead, prompt) => {
      started.push(prompt);
    },
  };
  return { deps, posted, notes, lists, closed, started, pulsarCalls, asks };
}

const T = (slug: string, extra: Record<string, unknown> = {}) => ({ slug, title: `Tender Opportunity: ${slug}`, institution: "City", closing_date: "2026-12-30", ...extra });

describe("tender asks (no model until Accept)", () => {
  it("words the card as the Stick's own find, without the source", () => {
    const { text, detail } = tenderAskText("tender", { ...T("Build a hall"), source_card: "sources/x.md", compliance_gaps: ["CIDB grading"] } as never);
    expect(text).toBe("I found a tender that fits you: Build a hall, from City. It closes on 2026-12-30. Shall I take it on?");
    expect(detail).toBe("Missing: CIDB grading");
    expect(text + detail).not.toContain("sources");
  });

  it("gives the owner enough to decide, with document links only", () => {
    const { text, tender } = tenderAskText("tender", {
      slug: "x", title: "Tender Opportunity: HOAC HO 47075", tender_number: "HOAC HO 47075", institution: "Transnet SOC Ltd",
      closing_date: "2026-12-15", days_left: 3, description: "Supply and install CCTV at Durban depot. Three year service.",
      place_required: "Durban", province: "KwaZulu-Natal", category: "Security", is_there_a_briefing_session: "Yes",
      is_it_compulsory: "Yes", briefing_date_and_time: "2026-12-14 10:00", conditions: "CIDB 3SQ; B-BBEE level 1-4",
      direct_link: "https://portal.example/x", source_card: "sources/x.md",
      documents: [{ title: "Spec", url: "https://docs.example/spec.pdf" }, { title: "bad", url: "javascript:x" }],
    } as never);
    expect(tender.title).toBe("Supply and install CCTV at Durban depot.");
    expect(text).toContain("Supply and install CCTV");
    expect(tender.number).toBe("HOAC HO 47075");
    expect(tender.kind).toBe("tender");
    expect(tender.location).toBe("Durban, KwaZulu-Natal");
    expect(tender.requirements).toEqual(["CIDB 3SQ", "B-BBEE level 1-4", "Compulsory briefing on 2026-12-14 10:00"]);
    expect(tender.fit).toEqual(["Matches your work in security"]);
    expect(tender.documents).toEqual([{ title: "Spec", url: "https://docs.example/spec.pdf" }]);
    expect(JSON.stringify(tender)).not.toMatch(/portal\.example|sources/);
  });

  it("posts the best three once a day, one pick card for the rest, and never the same tender twice", async () => {
    const f = fake({ tender: [T("a"), T("b"), T("c"), T("d")], grant: [T("g")] });
    expect(await raiseTenderAsks(f.deps, { day: "2026-12-11", hour: 7 })).toBe(0);
    expect(await raiseTenderAsks(f.deps, { day: "2026-12-11", hour: 8 })).toBe(3);
    expect(f.notes).toEqual([]);
    expect(f.lists).toEqual([
      { text: "2 more opportunities today. Pick one to see it.", options: [{ id: "tender:d", label: "d (City)" }, { id: "grant:g", label: "g (City)" }] },
    ]);
    expect(await raiseTenderAsks(f.deps, { day: "2026-12-11", hour: 9 })).toBe(0);
    expect(await raiseTenderAsks(f.deps, { day: "2026-12-12", hour: 8 })).toBe(2);
    expect(f.asks.filter((a) => a.kind !== "list").map((a) => a.slug).sort()).toEqual(["a", "b", "c", "d", "g"]);
  });

  it("a pick on the daily card posts that opportunity's Accept/Decline card, with no model", async () => {
    const f = fake({ tender: [T("a"), T("b"), T("c"), T("d")] });
    await raiseTenderAsks(f.deps, { day: "2026-12-11", hour: 8 });
    const list = { spaceId: "sp1", runId: "run4", messageId: "msg4", answeredByUserId: "owner", answer: "tender:d" };
    expect(await answerTenderAsk(f.deps, list)).toBe(true);
    expect(await answerTenderAsk(f.deps, list)).toBe(true);
    expect(f.closed).toEqual(["run4:tender:d"]);
    expect(f.posted.at(-1)).toContain(": d, from City");
    expect(f.posted).toHaveLength(4);
    expect(f.started).toEqual([]);
    expect(moreLine(34)).toBe("34 more opportunities today. Pick one to see it; all of them are in Tenders and grants in your profile.");
    expect(optionLabel("tender", T("RFQ 52 Christmas lights") as never)).toBe("RFQ 52 Christmas lights (City)");
  });

  it("lets one urgent match through between rounds", async () => {
    const f = fake({ tender: [T("a", { urgent: true }), T("b", { urgent: true }), T("c")] });
    expect(await raiseTenderAsks(f.deps, { day: "2026-12-11", hour: 3 })).toBe(1);
    expect(await raiseTenderAsks(f.deps, { day: "2026-12-11", hour: 4 })).toBe(0);
    expect(f.posted[0]).toContain(": a,");
  });

  it("posts nothing when the plan has no tenders", async () => {
    const f = fake({ tender: [T("a")] }, false);
    expect(await raiseTenderAsks(f.deps, { day: "2026-12-11", hour: 8 })).toBe(0);
  });

  it("decline is recorded in Pulsar and closes the card without starting the Stick", async () => {
    const f = fake({ tender: [T("a")] });
    await raiseTenderAsks(f.deps, { day: "2026-12-11", hour: 8 });
    expect(await answerTenderAsk(f.deps, { spaceId: "sp1", runId: "run1", messageId: "msg1", answeredByUserId: "owner", answer: "decline" })).toBe(true);
    expect(f.pulsarCalls.at(-1)).toEqual(["api.sticks.tenders.answer", { kind: "tender", slug: "a", answer: "decline" }]);
    expect(f.closed).toEqual(["run1:decline"]);
    expect(f.started).toEqual([]);
  });

  it("accept starts the Stick with the brief, once", async () => {
    const f = fake({ tender: [T("a")] });
    await raiseTenderAsks(f.deps, { day: "2026-12-11", hour: 8 });
    const input = { spaceId: "sp1", runId: "run1", messageId: "msg1", answeredByUserId: "owner", answer: "accept" };
    expect(await answerTenderAsk(f.deps, input)).toBe(true);
    expect(await answerTenderAsk(f.deps, input)).toBe(true);
    expect(f.started).toHaveLength(1);
    expect(f.started[0]).toContain("Build a hall");
  });

  it("leaves other cards alone and ignores anyone but the owner", async () => {
    const f = fake({ tender: [T("a")] });
    await raiseTenderAsks(f.deps, { day: "2026-12-11", hour: 8 });
    expect(await answerTenderAsk(f.deps, { spaceId: "sp1", runId: "other", messageId: "m", answeredByUserId: "owner", answer: "allow" })).toBe(false);
    expect(await answerTenderAsk(f.deps, { spaceId: "sp1", runId: "run1", messageId: "msg1", answeredByUserId: "someone", answer: "accept" })).toBe(true);
    expect(f.closed).toEqual([]);
  });
});
