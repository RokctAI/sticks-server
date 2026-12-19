import { describe, expect, it, vi } from "vitest";
import { acceptedPrompt, answerTenderAsk, openEarlierProjects, raiseTenderAsks, type TenderAskDeps, tenderAskText } from "./tender-asks.js";

const LEAD = { id: "bot1", spaceId: "sp1", userId: "owner" };

function fake(matches: Record<string, Array<Record<string, unknown>>>, allowed = true, projectName: string | null = null) {
  const asks: Array<{ bot_id: string; kind: string; slug: string; run_id: string; message_id: string; answer: string | null }> = [];
  const rounds = new Map<string, { round_day: string | null; urgent_day: string | null }>();
  const posted: string[] = [];
  const notes: string[] = [];
  const closed: string[] = [];
  const started: string[] = [];
  const pulsarCalls: Array<[string, Record<string, unknown>]> = [];
  const opened: string[][] = [];
  const openAnswers: Record<string, unknown> = {};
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
    if (text.includes("LEFT JOIN sticks_tender_opened")) {
      return asks
        .filter((a) => a.answer === "accept" && !opened.some((o) => o[0] === a.bot_id && o[1] === a.kind && o[2] === a.slug))
        .map((a) => ({ ...a, space_id: LEAD.spaceId, user_id: LEAD.userId }));
    }
    if (text.includes("FROM sticks_tender_asks a JOIN bots")) {
      return asks
        .filter((a) => a.run_id === v[0] && a.message_id === v[1])
        .map((a) => ({ ...a, space_id: LEAD.spaceId, user_id: LEAD.userId }));
    }
    if (text.startsWith("INSERT INTO sticks_tender_opened")) {
      if (!opened.some((o) => o.join() === [v[0], v[1], v[2]].join())) opened.push([v[0] as string, v[1] as string, v[2] as string, v[3] as string]);
      return [];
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
      if (cmd === "api.sticks.tenders.open_project") {
        const a = openAnswers[payload.slug as string];
        if (a instanceof Error) throw a;
        return a;
      }
      return { status: "accepted", project: { title: "Build a hall", name: projectName } };
    },
    postAsk: async (_lead, text) => {
      posted.push(text);
      n++;
      return { runId: `run${n}`, messageId: `msg${n}` };
    },
    postNote: async (_lead, text) => {
      notes.push(text);
    },
    closeAsk: async (a) => {
      closed.push(`${a.runId}:${a.answer}`);
    },
    startStick: async (_lead, prompt) => {
      started.push(prompt);
    },
  };
  return { deps, posted, notes, closed, started, pulsarCalls, asks, opened, openAnswers };
}

const T = (slug: string, extra: Record<string, unknown> = {}) => ({ slug, title: `Tender Opportunity: ${slug}`, institution: "City", closing_date: "2026-12-30", ...extra });

describe("tender asks (no model until Accept)", () => {
  it("words the card as the Stick's own find, without the source", () => {
    const { text, detail } = tenderAskText("tender", { ...T("Build a hall"), source_card: "sources/x.md", compliance_gaps: ["CIDB grading"] } as never);
    expect(text).toBe("I found a tender that fits you: Build a hall, from City. It closes on 2026-12-30. Shall I take it on?");
    expect(detail.split("\n").at(-1)).toBe("Missing: CIDB grading");
    expect(text + detail).not.toContain("sources");
  });

  it("the card carries value, where and what it requires, not just the title (Ray 2026-12-15)", () => {
    const { detail } = tenderAskText("tender", { ...T("Build a hall"), estimated_value: "R2 million", place_required: "Gauteng", conditions: "CIDB 5 grading; Tax clearance" } as never);
    expect(detail).toContain("Value: R2 million");
    expect(detail).toContain("Where: Gauteng");
    expect(detail).toContain("Requires: CIDB 5 grading; Tax clearance");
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

  it("posts the best three once a day, no count line, and never the same tender twice", async () => {
    const f = fake({ tender: [T("a"), T("b"), T("c"), T("d")], grant: [T("g")] });
    expect(await raiseTenderAsks(f.deps, { day: "2026-12-11", hour: 7 })).toBe(0);
    expect(await raiseTenderAsks(f.deps, { day: "2026-12-11", hour: 8 })).toBe(3);
    expect(f.notes).toEqual([]);
    expect(await raiseTenderAsks(f.deps, { day: "2026-12-11", hour: 9 })).toBe(0);
    expect(await raiseTenderAsks(f.deps, { day: "2026-12-12", hour: 8 })).toBe(2);
    expect(f.asks.map((a) => a.slug).sort()).toEqual(["a", "b", "c", "d", "g"]);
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

  it("accept stays answered when the Stick fails to start", async () => {
    const f = fake({ tender: [T("a")] });
    await raiseTenderAsks(f.deps, { day: "2026-12-11", hour: 8 });
    f.deps.startStick = async () => {
      throw new Error("engine busy");
    };
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const input = { spaceId: "sp1", runId: "run1", messageId: "msg1", answeredByUserId: "owner", answer: "accept" };
    expect(await answerTenderAsk(f.deps, input)).toBe(true);
    expect(f.closed).toEqual(["run1:accept"]);
    expect(errors).toHaveBeenCalled();
    errors.mockRestore();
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

  it("the accept prompt names the project and asks for one plan, or says no project opened", () => {
    const opened = acceptedPrompt("tender", { name: "PROJ-0001", title: "Build a hall" });
    expect(opened).toContain("Pulsar opened project PROJ-0001");
    expect(opened).toContain("call tenders_plan once");
    expect(opened).toContain("don't add those again");
    const none = acceptedPrompt("grant", { title: "Seed fund", name: null });
    expect(none).toContain("could not open a project");
    expect(none).not.toContain("tenders_plan");
    expect(none).toContain("Seed fund");
  });

  it("a grant's accept prompt reads the grant's own page and adds no tender papers (Ray 2026-12-19)", () => {
    const grant = acceptedPrompt("grant", { name: "PROJ-0002", title: "Research partnership" });
    expect(grant).toContain("Pulsar opened project PROJ-0002");
    expect(grant).toContain("open the grant's own page");
    expect(grant).toContain("call tenders_plan once");
    expect(grant).toContain("Add no tender papers");
    expect(grant).toContain("work the application");
    expect(grant).not.toContain("SBD/MBD");
    expect(grant).not.toContain("don't add those again");
    expect(acceptedPrompt("tender", { name: "PROJ-0001" })).toContain("SBD/MBD");
  });

  it("opens the project of each earlier accept once, says so in the chat, and skips closed ones (Ray 2026-12-18)", async () => {
    const f = fake({ tender: [T("a"), T("b"), T("c"), T("d")] });
    await raiseTenderAsks(f.deps, { day: "2026-12-11", hour: 8 });
    await raiseTenderAsks(f.deps, { day: "2026-12-12", hour: 8 });
    const answer = (n: number, a: string) =>
      answerTenderAsk(f.deps, { spaceId: "sp1", runId: `run${n}`, messageId: `msg${n}`, answeredByUserId: "owner", answer: a });
    await answer(1, "accept");
    await answer(2, "accept");
    await answer(3, "decline");
    await answer(4, "accept");
    Object.assign(f.openAnswers, {
      a: { status: "opened", name: "PROJ-1", title: "Build a hall" },
      b: { status: "gone", name: null },
      d: new Error("Pulsar answered 500"),
    });
    expect(await openEarlierProjects(f.deps)).toBe(1);
    expect(f.notes).toEqual(["I've opened the project for the tender you accepted earlier: Build a hall. It's in Projects, with the documents to get ready."]);
    expect(f.pulsarCalls.filter(([c]) => c === "api.sticks.tenders.open_project").map(([, p]) => p.slug)).toEqual(["a", "b", "d"]);
    f.openAnswers.d = { status: "already", name: "PROJ-4" };
    expect(await openEarlierProjects(f.deps)).toBe(0);
    expect(f.pulsarCalls.filter(([c]) => c === "api.sticks.tenders.open_project").map(([, p]) => p.slug)).toEqual(["a", "b", "d", "d"]);
    expect(f.opened.map((o) => `${o[2]}:${o[3]}`)).toEqual(["a:opened", "b:gone", "d:already"]);
    expect(await openEarlierProjects(f.deps)).toBe(0);
    expect(f.notes).toHaveLength(1);
  });

  it("an accept that opens its project now is not sent again", async () => {
    const f = fake({ tender: [T("a")] }, true, "PROJ-9");
    await raiseTenderAsks(f.deps, { day: "2026-12-11", hour: 8 });
    await answerTenderAsk(f.deps, { spaceId: "sp1", runId: "run1", messageId: "msg1", answeredByUserId: "owner", answer: "accept" });
    expect(f.opened).toEqual([["bot1", "tender", "a", "opened"]]);
    expect(await openEarlierProjects(f.deps)).toBe(0);
    expect(f.pulsarCalls.some(([c]) => c === "api.sticks.tenders.open_project")).toBe(false);
  });

  it("leaves other cards alone and ignores anyone but the owner", async () => {
    const f = fake({ tender: [T("a")] });
    await raiseTenderAsks(f.deps, { day: "2026-12-11", hour: 8 });
    expect(await answerTenderAsk(f.deps, { spaceId: "sp1", runId: "other", messageId: "m", answeredByUserId: "owner", answer: "allow" })).toBe(false);
    expect(await answerTenderAsk(f.deps, { spaceId: "sp1", runId: "run1", messageId: "msg1", answeredByUserId: "someone", answer: "accept" })).toBe(true);
    expect(f.closed).toEqual([]);
  });
});
