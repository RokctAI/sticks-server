import { describe, expect, it } from "vitest";
import type { BusinessChief } from "./business-chiefs.js";
import { answerProjectOffer, type DueProject, offerBlock, offerFor, type ProjectOfferDeps, raiseProjectOffers, readDue } from "./project-offers.js";

const TODAY = "2026-12-23";
const at = (day: string, hour = 9) => ({ day, hour });
const MANDY: BusinessChief = { id: "mandy", spaceId: "sp1", userId: "ray", org: "hub" };
const JO: BusinessChief = { id: "jo", spaceId: "sp2", userId: "thabo", org: "acme" };

const project = (p: Partial<DueProject> = {}): DueProject => ({
  name: "PROJ-1", title: "Supply of school furniture, Polokwane", company: "Sticks Platforms", due: "2026-12-18", from: "tender", slug: "polokwane",
  bid: null, result: null, tasks: 8, tasks_done: 2, tasks_total: 8, files: 2, in_books: 0, ...p,
});
const ids = (c: { actions: Array<{ id: string }> } | undefined) => c?.actions.map((a) => a.id);

describe("the words of an offer (the pictures Ray said yes to on 2026-12-23)", () => {
  it("a tender with no record of a bid: delete, from the morning after it closed", () => {
    const card = offerFor(project(), TODAY)!;
    expect(card.offer).toBe("delete");
    expect(card.text).toBe(
      "Should I delete this project?\n\nSupply of school furniture, Polokwane, for Sticks Platforms. The tender closed on 18 December and I have no record that a bid was sent.\n\nIts 8 tasks and 2 files go with it.",
    );
    expect(card.actions).toEqual([
      { id: "delete", label: "Yes, delete it: You can't bring it back." },
      { id: "sent", label: "We did send a bid: I'll ask later if you won." },
      { id: "later", label: "Ask me in a week" },
      { id: "keep", label: "No, keep it: I won't ask again." },
    ]);
    expect(offerFor(project(), "2026-12-18")).toBeUndefined();
    expect(offerFor(project(), "2026-12-19")?.offer).toBe("delete");
  });

  it("a bid that went in: did you win, two weeks after it closed", () => {
    const p = project({ title: "Water tanks for clinics, Thohoyandou", due: "2026-12-04", bid: { reference: "ETR-2291", at: "2026-12-01" } });
    expect(offerFor(p, "2026-12-17")).toBeUndefined();
    const card = offerFor(p, "2026-12-18")!;
    expect(card.text).toBe(
      "Did you win this tender?\n\nWater tanks for clinics, Thohoyandou, for Sticks Platforms. Your bid went in on 1 December, reference ETR-2291, and the tender closed on 4 December.",
    );
    expect(card.actions).toEqual([
      { id: "won", label: "Yes, we won: The project stays and the work goes on." },
      { id: "lost", label: "No, delete the project: The record of your bid stays." },
      { id: "later", label: "Not heard yet: I'll ask again in two weeks." },
    ]);
    expect(offerFor({ ...p, bid: { reference: "", at: "" } }, "2026-12-18")!.text).toContain("You told me that a bid was sent, and the tender closed on 4 December.");
    expect(offerFor({ ...p, bid: { reference: "", at: "2026-12-01" } }, "2026-12-18")!.text).toContain("Your bid went in on 1 December, and the tender closed");
  });

  it("any other project: archive, a week after its date", () => {
    const p = project({ from: null, title: "New office fit-out", company: "Juvo", due: "2026-12-14", tasks_total: 4, tasks_done: 3 });
    expect(offerFor(p, "2026-12-20")).toBeUndefined();
    const card = offerFor(p, "2026-12-21")!;
    expect(card.text).toBe("Should I archive this project?\n\nNew office fit-out, for Juvo. It was due on 14 December, and 3 of its 4 tasks are done.");
    expect(ids(card)).toEqual(["archive", "later", "keep"]);
    const said = (tasks_done: number, tasks_total: number) => offerFor({ ...p, tasks_done, tasks_total }, TODAY)!.text.split("14 December")[1];
    expect([said(0, 4), said(1, 4), said(4, 4), said(1, 1), said(0, 1), said(0, 0)]).toEqual([
      ", and none of its 4 tasks is done.", ", and 1 of its 4 tasks is done.", ", and all 4 of its tasks are done.",
      ", and its one task is done.", ", and its one task isn't done yet.", ".",
    ]);
  });

  it("a project in the books is only offered for archiving, whatever it was for", () => {
    const card = offerFor(project({ in_books: 2 }), TODAY)!;
    expect(card.offer).toBe("archive");
    expect(card.text).toContain("It's in your books, so it can't be deleted.");
    expect(ids(card)).toEqual(["archive", "sent", "later", "keep"]);
    expect(offerFor(project({ in_books: 1, bid: { reference: "R", at: "2026-12-01" }, due: "2026-12-01" }), TODAY)!.actions[1]!.label).toBe(
      "No, archive the project: It's in your books, so it stays there.",
    );
  });

  it("a grant has an application, not a bid; one task and an old date read right", () => {
    const p = project({ from: "grant", due: "2025-11-30", tasks: 1, files: 0, company: "" });
    expect(offerFor(p, TODAY)!.text).toBe(
      "Should I delete this project?\n\nSupply of school furniture, Polokwane. The grant closed on 30 November 2025 and I have no record that an application was sent.\n\nIts 1 task goes with it.",
    );
    expect(offerFor({ ...p, tasks: 0 }, TODAY)!.text).not.toContain("with it");
    expect(offerFor(p, TODAY, true)!.text).toContain("Did you get this grant?");
  });

  it("no answer is the recommended one", () => {
    expect(offerBlock(offerFor(project(), TODAY)!)).toMatchObject({ kind: "ask", recommend: false, status: "pending" });
  });

  it("reads Pulsar's list and leaves out what says too little", () => {
    expect(readDue({ ok: true, projects: [project(), { name: "X" }, { due: "2026-01-01" }, null, { name: "Y", due: "2026-01-01", from: "other", tasks: "x" }] }).map((p) => [p.name, p.from, p.tasks])).toEqual([
      ["PROJ-1", "tender", 8], ["Y", null, 0],
    ]);
    expect(readDue({ ok: false, projects: [project()] })).toEqual([]);
  });
});

/** The one table in memory, answering the statements of project-offers.ts, and a Pulsar that keeps its projects. */
function world(projects: Record<string, DueProject[]>, chiefs = [MANDY, JO]) {
  type Row = Record<string, unknown>;
  const team = [...chiefs, MANDY, JO];
  let rows: Row[] = [];
  let n = 0;
  const cards: Array<{ to: string; text: string; run: string }> = [];
  const notes: string[] = [];
  const closed: string[] = [];
  const withdrawn: string[] = [];
  const cleared: Array<[string, Record<string, unknown>]> = [];
  const bids: string[] = [];
  const results: string[] = [];
  const said: Record<string, unknown> = {};
  let away = false;
  const mine = (v: unknown[]) => rows.filter((r) => r.run_id === v[0] && r.message_id === v[1]);
  const deps: ProjectOfferDeps = {
    query: async (sql, v = []) => {
      if (sql.startsWith("CREATE TABLE")) return [];
      if (/^SELECT org, .* WHERE org = \$1$/.test(sql)) return rows.filter((r) => r.org === v[0]).map((r) => ({ ...r }));
      if (sql.startsWith("SELECT o.org")) return mine(v).map((r) => ({ ...r, space_id: team.find((c) => c.id === r.bot_id)!.spaceId, user_id: team.find((c) => c.id === r.bot_id)!.userId }));
      if (sql.startsWith("DELETE")) {
        const gone = mine(v).filter((r) => r.answer === null);
        rows = rows.filter((r) => !gone.includes(r));
        return gone;
      }
      if (sql.startsWith("INSERT")) {
        const [org, name, bot_id, offer, title, source, slug, due, run_id, message_id, sent, posted_on] = v;
        rows = rows.filter((r) => r.org !== org || r.project !== name);
        rows.push({ org, project: name, bot_id, offer, title, source, slug, due, run_id, message_id, sent, posted_on, answer: null, again_on: null });
        return [];
      }
      const row = mine(v)[0]!;
      if (sql.includes("SET answer = $3")) {
        if (row.answer !== null) return [];
        row.answer = v[2];
        return [1];
      }
      if (sql.includes("SET answer = NULL")) row.answer = null;
      else if (sql.includes("SET sent = true")) [row.sent, row.again_on] = [true, v[2]];
      else if (sql.includes("SET again_on")) row.again_on = v[2];
      else throw new Error(`unexpected query: ${sql}`);
      return [];
    },
    chiefs: async () => chiefs,
    pulsar: async (org, path, body) => {
      if (away) throw new Error("no answer");
      if (path === "/projects/due") return { ok: true, projects: projects[org] ?? [] };
      cleared.push([org, body]);
      const refusal = said[String(body.action)];
      if (refusal) return { ok: false, reason: refusal };
      projects[org] = (projects[org] ?? []).filter((p) => p.name !== body.name);
      return { ok: true };
    },
    bidSent: async (bot, kind, slug) => void bids.push(`${bot}:${kind}:${slug}`),
    bidResult: async (bot, kind, slug, result, userId) => void results.push(`${bot}:${kind}:${slug}:${result}:${userId}`),
    ownerName: async (_org, userId) => (userId === "staff" ? undefined : `${userId}@example.com`),
    postCard: async (lead, blocks) => {
      n++;
      cards.push({ to: lead.id, text: String((blocks[0] as { text: string }).text), run: `run${n}` });
      return { runId: `run${n}`, messageId: `msg${n}` };
    },
    postNote: async (_lead, words) => void notes.push(words),
    closeAsk: async (a) => void closed.push(`${a.runId}:${a.answer}`),
    withdrawAsk: async (a) => void withdrawn.push(a.runId),
  };
  const tap = (answer: string, by = "ray", today = TODAY, run = `run${n}`) =>
    answerProjectOffer(deps, { spaceId: by === "thabo" ? "sp2" : "sp1", runId: run, messageId: run.replace("run", "msg"), answeredByUserId: by, answer }, today);
  return { deps, cards, notes, closed, withdrawn, cleared, bids, results, said, tap, projects, rows: () => rows, setAway: (v: boolean) => (away = v) };
}

describe("when an offer comes", () => {
  it("each business hears of its own project from its own chief, the oldest first, one at a time and one a day", async () => {
    const w = world({ hub: [project({ name: "A", due: "2026-12-01" }), project({ name: "B" })], acme: [project({ name: "C", title: "Acme's own" })] });
    expect(await raiseProjectOffers(w.deps, at(TODAY))).toBe(2);
    expect(w.cards.map((c) => c.to)).toEqual(["mandy", "jo"]);
    expect(w.cards[0]!.text).toContain("1 December");
    expect(w.cards[1]!.text).toContain("Acme's own");
    expect(await raiseProjectOffers(w.deps, at("2026-12-24"))).toBe(0); // still open
    await w.tap("keep", "ray", TODAY, "run1");
    expect(await raiseProjectOffers(w.deps, at(TODAY, 20))).toBe(0); // one a day
    expect(await raiseProjectOffers(w.deps, at("2026-12-24"))).toBe(1);
    expect(w.cards.at(-1)!.text).toContain("18 December");
  });

  it("never at night, never without a chief, and nothing when Pulsar can't say", async () => {
    const w = world({ hub: [project()] });
    expect(await raiseProjectOffers(w.deps, at(TODAY, 7))).toBe(0);
    w.setAway(true);
    expect(await raiseProjectOffers(w.deps, at(TODAY))).toBe(0);
    expect(await raiseProjectOffers(world({ hub: [project()] }, []).deps, at(TODAY))).toBe(0);
  });

  it("a card goes when its project was cleared, finished or moved by hand, and an open one stays when Pulsar is away", async () => {
    const w = world({ hub: [project()] });
    await raiseProjectOffers(w.deps, at(TODAY));
    w.setAway(true);
    await raiseProjectOffers(w.deps, at("2026-12-24"));
    expect(w.withdrawn).toEqual([]);
    w.setAway(false);
    w.projects.hub = [];
    expect(await raiseProjectOffers(w.deps, at("2026-12-24"))).toBe(0);
    expect(w.withdrawn).toEqual(["run1"]);
    expect(w.rows()).toEqual([]);
    expect(await w.tap("delete", "ray", TODAY, "run1")).toBe(false); // a phone that still showed it
    expect(w.cleared).toEqual([]);
  });

  it("a new chief brings an open question of the one before", async () => {
    const chiefs = [MANDY];
    const w = world({ hub: [project()] }, chiefs);
    await raiseProjectOffers(w.deps, at(TODAY));
    chiefs[0] = { ...MANDY, id: "jo" };
    expect(await raiseProjectOffers(w.deps, at("2026-12-24"))).toBe(1);
    expect(w.withdrawn).toEqual(["run1"]);
    expect(w.cards.at(-1)!.to).toBe("jo");
  });
});

describe("what a tap does", () => {
  const start = async (p: Partial<DueProject> = {}) => {
    const w = world({ hub: [project(p)] });
    await raiseProjectOffers(w.deps, at(TODAY));
    return w;
  };

  it("nothing is deleted before the yes, and the yes goes to Pulsar with the owner's name", async () => {
    const w = await start();
    expect(w.cleared).toEqual([]);
    expect(await w.tap("delete")).toBe(true);
    expect(w.cleared).toEqual([["hub", { name: "PROJ-1", action: "delete", approved_by: "ray@example.com" }]]);
    expect(w.closed).toEqual(["run1:delete"]);
    expect(w.notes).toEqual([]);
    await w.tap("delete");
    expect(w.cleared).toHaveLength(1);
  });

  it("somebody else's tap, an unknown answer and another card's answer do nothing", async () => {
    const w = await start();
    expect(await w.tap("delete", "staff")).toBe(true);
    expect(await w.tap("delete", "thabo")).toBe(true);
    expect(await w.tap("archive")).toBe(true); // not on this card
    expect(await w.tap("burn")).toBe(true);
    expect(await w.tap("delete", "ray", TODAY, "run99")).toBe(false);
    expect([w.cleared, w.closed]).toEqual([[], []]);
  });

  it("put off: it comes again after a week, and a kept one never does, also when its date is moved", async () => {
    const w = await start();
    await w.tap("later");
    expect(await raiseProjectOffers(w.deps, at("2026-12-29"))).toBe(0);
    expect(await raiseProjectOffers(w.deps, at("2026-12-30"))).toBe(1);
    await w.tap("keep", "ray", "2026-12-30");
    w.projects.hub = [project({ due: "2027-01-15" })];
    expect(await raiseProjectOffers(w.deps, at("2027-03-01"))).toBe(0);
    expect(w.cleared).toEqual([]);
  });

  it("'We did send a bid' is recorded, and the question becomes whether they won", async () => {
    const w = await start();
    await w.tap("sent");
    expect(w.bids).toEqual(["mandy:tender:polokwane"]);
    expect(await raiseProjectOffers(w.deps, at("2026-12-31"))).toBe(0);
    expect(await raiseProjectOffers(w.deps, at("2027-01-01"))).toBe(1); // two weeks after it closed
    expect(w.cards.at(-1)!.text).toContain("Did you win this tender?");
    await w.tap("later", "ray", "2027-01-01");
    expect(await raiseProjectOffers(w.deps, at("2027-01-14"))).toBe(0);
    expect(await raiseProjectOffers(w.deps, at("2027-01-15"))).toBe(1);
    await w.tap("lost", "ray", "2027-01-15");
    expect(w.cleared.map(([, b]) => b.action)).toEqual(["delete"]);
    expect(w.results).toEqual(["mandy:tender:polokwane:lost:ray"]);
  });

  it("won: the project stays and nobody asks again", async () => {
    const w = await start({ due: "2026-12-01", bid: { reference: "R", at: "2026-11-30" } });
    await w.tap("won");
    expect(await raiseProjectOffers(w.deps, at("2027-06-01"))).toBe(0);
    expect(w.cleared).toEqual([]);
    expect(w.results).toEqual(["mandy:tender:polokwane:won:ray"]);
  });

  it("a result that a person marked on the project's page is not asked for again", () => {
    const sent = { due: "2026-12-01", bid: { reference: "R", at: "2026-11-30" } };
    expect(offerFor(project({ ...sent, result: "won" }), "2027-06-01")).toBeUndefined();
    const lost = offerFor(project({ ...sent, result: "lost" }), "2026-12-02")!; // no two weeks to wait
    expect(lost.offer).toBe("delete");
    expect(lost.text).toContain("You marked your bid as lost, and the tender closed on 1 December.");
    expect(lost.actions.map((a) => a.id)).toEqual(["delete", "later", "keep"]);
    expect(offerFor(project({ ...sent, result: "withdrawn", in_books: 1 }), "2026-12-02")!.offer).toBe("archive");
    expect(readDue({ ok: true, projects: [{ name: "A", due: "2026-12-01", result: "maybe" }] })[0]!.result).toBeNull();
  });

  it("an invoice that came in meanwhile: it is archived instead, and the Stick says so", async () => {
    const w = await start();
    w.said.delete = "in_books";
    await w.tap("delete");
    expect(w.cleared.map(([, b]) => b.action)).toEqual(["delete", "archive"]);
    expect(w.notes).toEqual(["Supply of school furniture, Polokwane is in your books now, so I archived it instead. You can bring it back in Projects."]);
    expect(w.closed).toEqual(["run1:delete"]);
  });

  it("when it can't be done nothing changes, the Stick says why, and the card can be tapped again", async () => {
    const w = await start();
    for (const [reason, words] of [["not_owner", "Only the owner"], ["read_only", "your plan is stopped"], ["service_unavailable", "Please tap your answer again"]] as const) {
      w.said.delete = reason;
      await w.tap("delete");
      expect(w.notes.at(-1)).toContain(words);
    }
    w.setAway(true);
    await w.tap("delete");
    expect(w.closed).toEqual([]);
    w.setAway(false);
    delete w.said.delete;
    await w.tap("delete");
    expect(w.closed).toEqual(["run1:delete"]);
  });
});
