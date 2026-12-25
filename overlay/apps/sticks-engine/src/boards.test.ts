import { describe, expect, it } from "vitest";
import type { SqlQuery } from "./plugin-draft-store.js";
import {
  ADVISORY_SEATS, BBBEE_SKILL_NAME, BOARD_CALLS_PATH, CHIEF_PROXY_SEAT, DIRECTOR_SEATS,
  FAILED_PAUSE_MS, INVESTORS_CLOSED, INVESTORS_OPEN, MINUTES_PATH, NO_MINUTES, PROXY_REPORT_PATH, SEATS, boardCallRule, boardsPass, buildAgenda, parseCalls,
  pausedUntil, proxyCard, regularDue, sittingFailed, sittingPrompt, SITTING_MAX_MS, type BoardDeps,
} from "./boards.js";
import { BOARD_REPORTS_PATH, BRIEF_FOR_BOARD_PATH } from "./board-notes.js";
import { briefPrompt } from "./lead-stick.js";
import { MARKET_WATCH_INSTRUCTIONS, marketWatchSpawnKey } from "./market-watch.js";
import { PLATFORM_SKILLS } from "./skills.generated.js";
import { ONBOARDING_WAIT_NOTE, type OnboardingState } from "./onboarding-gate.js";

const TZ = "Africa/Johannesburg";
const lead = { id: "cos", spaceId: "s1", userId: "u1" };
type Row = Record<string, unknown>;

function fakeDeps(opts: { notes?: Record<string, string>; sittings?: Row[]; onboarding?: OnboardingState; business?: boolean; investors?: boolean | Error; knowledge?: BoardDeps["knowledge"]; accounts?: BoardDeps["accounts"] } = {}) {
  const notes: Record<string, { content: string; at: Date }> = {};
  const setNote = (k: string, content: string, at = new Date("2026-01-01T00:00:00Z")) => { notes[k] = { content, at }; };
  for (const [k, v] of Object.entries(opts.notes ?? {})) setNote(k, v);
  const sittings: Row[] = [
    { id: "q4", space_id: "s1", board: "directors", reason: "quarterly", regular: true, seats: {}, proxies: {}, phase: "sitting", opened_at: new Date("2026-10-01T06:00:00Z"), closed_at: new Date("2026-10-01T08:00:00Z"), minutes: null },
    ...(opts.sittings ?? []),
  ];
  const bots: Row[] = [{ id: "mw", spawnKey: marketWatchSpawnKey("s1"), archived: false }];
  const started: Array<{ id: string; prompt: string }> = [];
  const posted: string[] = [];
  const memberDeletes: string[] = [];
  const waitNoted = new Set<string>();
  let onboarding: OnboardingState = opts.onboarding ?? "done";
  const query = async (text: string, v: unknown[] = []) => {
    if (text.startsWith("SELECT space_id FROM sticks_onboarding_wait")) return waitNoted.has(String(v[0])) ? [{ space_id: v[0] }] : [];
    if (text.startsWith("INSERT INTO sticks_onboarding_wait")) { waitNoted.add(String(v[0])); return []; }
    if (text.startsWith("DELETE FROM sticks_onboarding_wait")) { waitNoted.delete(String(v[0])); return []; }
    if (text.startsWith("SELECT content FROM memory_documents")) { const n = notes[`${v[0]}:${v[1]}`]; return n ? [{ content: n.content }] : []; }
    if (text.startsWith(`SELECT "updatedAt" FROM memory_documents`)) { const n = notes[`${v[0]}:${v[1]}`]; return n ? [{ updatedAt: n.at }] : []; }
    if (text.startsWith("UPDATE memory_documents SET content = ''")) { setNote(`${v[0]}:${v[2]}`, ""); return []; }
    if (text.startsWith("INSERT INTO memory_documents")) { setNote(`${v[3]}:${v[4]}`, String(v[5])); return []; }
    if (text.startsWith(`SELECT id FROM bots WHERE "spawnKey"`)) return bots.filter((b) => b.spawnKey === v[0]).map((b) => ({ id: b.id }));
    if (text.startsWith("SELECT * FROM sticks_board_sittings")) return [...sittings].reverse();
    if (text.startsWith("SELECT minutes FROM sticks_board_sittings")) return sittings.filter((s) => s.minutes && s.board === v[1]).slice(-1);
    if (text.startsWith("INSERT INTO sticks_board_sittings")) { sittings.push({ id: v[0], space_id: v[1], board: v[2], reason: v[3], regular: v[4], agenda: v[5], phase: "briefing", seats: {}, proxies: {}, opened_at: v[6], closed_at: null, minutes: null }); return []; }
    if (text.startsWith("UPDATE sticks_board_sittings SET seats")) { const s = sittings.find((x) => x.id === v[0])!; Object.assign(s, { seats: JSON.parse(String(v[1])), proxies: JSON.parse(String(v[2])), phase: "sitting", seated_at: v[3] }); return []; }
    if (text.startsWith("UPDATE sticks_board_sittings SET closed_at")) { const s = sittings.find((x) => x.id === v[0])!; s.closed_at = v[1]; s.minutes = v[2]; return []; }
    if (text.startsWith("INSERT INTO bots")) { bots.push({ id: v[0], name: v[3], instructions: v[5], spawnKey: v[7], archived: false }); return []; }
    if (text.startsWith(`SELECT id FROM bots WHERE "archivedAt" IS NOT NULL`)) return bots.filter((b) => String(b.spawnKey).startsWith("sticks-board:") && b.archived).map((b) => ({ id: b.id }));
    if (text.startsWith("DELETE FROM chat_group_members")) { memberDeletes.push(...(v[0] as string[])); return []; }
    if (text.startsWith("DELETE FROM bots")) { for (const id of v[0] as string[]) { const i = bots.findIndex((b) => b.id === id && String(b.spawnKey).startsWith("sticks-board:")); if (i >= 0) bots.splice(i, 1); } return []; }
    return [];
  };
  const deps: BoardDeps = {
    query, leads: async () => [lead], isOperator: async () => true,
    startStick: async (s, prompt) => { started.push({ id: s.id, prompt }); },
    postNote: async (_s, text) => { posted.push(text); },
    onboarding: async () => onboarding,
    business: async () => opts.business ?? true,
    knowledge: opts.knowledge ?? (async () => () => ""),
    accounts: opts.accounts ?? (async () => {}),
    investors: async () => {
      if (opts.investors instanceof Error) throw opts.investors;
      return opts.investors ?? false;
    },
    timezone: TZ,
  };
  return { deps, notes, setNote, sittings, bots, started, posted, memberDeletes, setOnboarding: (x: OnboardingState) => { onboarding = x; } };
}

const WED = new Date("2026-12-16T10:00:00Z");
const later = (ms: number) => new Date(WED.getTime() + ms);

describe("two boards (Ray 2026-12-11)", () => {
  it("advisory sits weekly on Monday morning; directors once a quarter", () => {
    const monday = new Date("2026-12-14T05:00:00Z");
    expect(regularDue("advisory", undefined, monday, TZ)).toBe(true);
    expect(regularDue("advisory", new Date("2026-12-14T04:40:00Z"), monday, TZ)).toBe(false);
    expect(regularDue("advisory", undefined, new Date("2026-12-15T05:00:00Z"), TZ)).toBe(false);
    expect(regularDue("directors", new Date("2026-10-01T06:00:00Z"), monday, TZ)).toBe(false);
    expect(regularDue("directors", new Date("2026-10-01T06:00:00Z"), new Date("2027-01-01T06:30:00Z"), TZ)).toBe(true);
    expect(regularDue("directors", new Date("2026-10-01T06:00:00Z"), new Date("2027-01-01T04:00:00Z"), TZ)).toBe(false);
  });

  it("reads the chief of staff's calls", () => {
    expect(parseCalls("- advisory: revenue down 18%\nnoise\ndirectors: buy a second truck")).toEqual([
      { board: "advisory", reason: "revenue down 18%" },
      { board: "directors", reason: "buy a second truck" },
    ]);
  });

  it("seats: permanent Sticks (chief of staff, Market watch) sit only by proxy", () => {
    expect(ADVISORY_SEATS.map((s) => s.name)).toEqual(["Advisory chair", "Market watch (proxy)", "Customers & sales", "Funding", "Sector expert"]);
    expect(DIRECTOR_SEATS.map((s) => s.name)).toEqual(["Board chair", "Finance & audit", "Risk & compliance"]);
    expect(SEATS.advisory.filter((s) => s.proxyOf).map((s) => s.proxyOf)).toEqual(["market", "chief"]);
    expect(SEATS.directors.filter((s) => s.proxyOf).map((s) => s.proxyOf)).toEqual(["chief"]);
    expect(DIRECTOR_SEATS[0]!.card).toContain("not the legal board");
    // Risk & compliance finds the B-BBEE skill under the name it has in the skills folder; no other seat pays for it.
    expect(PLATFORM_SKILLS.find((x) => x.key === "bbbee")!.name).toBe(BBBEE_SKILL_NAME);
    const named = [...ADVISORY_SEATS, ...DIRECTOR_SEATS].filter((x) => x.card.includes(`read the ${BBBEE_SKILL_NAME} skill`));
    expect(named.map((x) => x.key)).toEqual(["risk"]);
    expect(proxyCard("chief", "cos", "Want the truck")).toContain("ask the chief of staff right then");
    expect(MARKET_WATCH_INSTRUCTIONS).toContain("never sit on a board yourself");
  });

  it("agendas: open actions, what called it, standing items; special sittings stay short", () => {
    expect(buildAgenda("advisory", true, [], "m")).toEqual(["Open actions from the last minutes", "The market since the last sitting", "Customers and sales", "Funding, grants and tenders worth going for", "How companies in this sector are doing it better"]);
    // The hub team's own board looks for no money to win: a business's chief brings what fits it (Ray 2026-12-23).
    expect(buildAgenda("advisory", true, [], undefined, false)).toEqual(["The market since the last sitting", "Customers and sales", "How companies in this sector are doing it better"]);
    expect(buildAgenda("directors", false, ["buy a truck"])).toEqual(["Decision: buy a truck", "Risks and cost of the decision", "Approve, push back or block"]);
  });

  it("a called sitting: agenda to the permanent Sticks first, seated once briefs are in, proxies carry the brief", async () => {
    const f = fakeDeps({
      notes: { [`cos:${BOARD_CALLS_PATH}`]: "directors: buy a second truck" },
      sittings: [{ id: "old", space_id: "s1", board: "directors", reason: "q", regular: true, seats: {}, proxies: {}, phase: "sitting", opened_at: new Date("2026-12-01T06:00:00Z"), closed_at: new Date("2026-12-01T08:00:00Z"), minutes: "Agreed: cut costs." }],
    });
    expect((await boardsPass(f.deps, WED)).opened).toBe(1);
    expect(f.started.map((s) => s.id)).toEqual(["cos"]); // only the chief of staff sends a proxy to the directors
    expect(f.started[0]!.prompt).toContain("Decision: buy a second truck");
    expect(f.bots).toHaveLength(1); // nobody seated yet
    await boardsPass(f.deps, later(600_000)); // brief not rewritten: still waiting
    expect(f.bots).toHaveLength(1);
    f.setNote(`cos:${BRIEF_FOR_BOARD_PATH}`, "Truck: yes, cash R400k.", later(900_000));
    await boardsPass(f.deps, later(1_200_000));
    expect(f.bots.slice(1).map((b) => b.name)).toEqual([...DIRECTOR_SEATS.map((s) => s.name), CHIEF_PROXY_SEAT.name]);
    expect(String(f.bots.find((b) => b.name === CHIEF_PROXY_SEAT.name)!.instructions)).toContain("Truck: yes, cash R400k.");
    const chair = f.started[1]!.prompt;
    expect(chair).toContain("1. Open actions from the last minutes");
    expect(chair).toContain("Agreed: cut costs.");
    expect(chair).toContain("item by item");
  });

  it("each member knows its own seat, and has its account before the chair starts (Ray 2026-12-25)", async () => {
    const order: string[] = [];
    const f = fakeDeps({
      notes: { [`cos:${BOARD_CALLS_PATH}`]: "directors: buy a second truck" },
      knowledge: async (_lead, sitting) => (seat) => `KNOWS ${sitting.board}.${seat}`,
      accounts: async () => void order.push(`accounts for ${f.bots.length - 1}`),
    });
    const start = f.deps.startStick;
    f.deps.startStick = async (s, prompt) => (order.push(`start ${f.bots.find((b) => b.id === s.id)?.name ?? s.id}`), start(s, prompt));
    await boardsPass(f.deps, WED);
    expect(f.started[0]!.prompt).toContain("what the company owes");
    await boardsPass(f.deps, later(3_700_000));
    expect(order).toEqual(["start cos", "accounts for 4", "start Board chair"]);
    const card = (name: string) => String(f.bots.find((b) => b.name === name)!.instructions);
    expect(card("Finance & audit")).toContain("KNOWS directors.finance");
    expect(card("Finance & audit")).toContain("never name the engine");
    expect(card("Risk & compliance")).toContain("KNOWS directors.risk");
    // A proxy speaks from its permanent Stick's brief, not from a seat.
    expect(card(CHIEF_PROXY_SEAT.name)).not.toContain("KNOWS");
  });

  it("a board still sits when the knowledge or the accounts can't be had", async () => {
    const no = async () => { throw new Error("no"); };
    const f = fakeDeps({ notes: { [`cos:${BOARD_CALLS_PATH}`]: "directors: buy a second truck" }, knowledge: no, accounts: no });
    await boardsPass(f.deps, WED);
    await boardsPass(f.deps, later(3_700_000));
    expect(f.bots.some((b) => b.name === "Finance & audit")).toBe(true);
    expect(f.started).toHaveLength(2);
  });

  it("a business's advisory board has its Funding seat", async () => {
    const f = fakeDeps({ notes: { [`cos:${BOARD_CALLS_PATH}`]: "advisory: revenue down 18%" } });
    await boardsPass(f.deps, WED);
    await boardsPass(f.deps, later(3_700_000));
    expect(f.bots.some((b) => b.name === "Funding")).toBe(true);
  });

  it("the Funding seat keeps quiet about investors unless the owner is open to them (Ray 2026-12-24)", async () => {
    for (const [investors, says] of [[false, INVESTORS_CLOSED], [new Error("Pulsar is away"), INVESTORS_CLOSED], [true, INVESTORS_OPEN]] as const) {
      const f = fakeDeps({ investors, notes: { [`cos:${BOARD_CALLS_PATH}`]: "advisory: revenue down 18%" } });
      await boardsPass(f.deps, WED);
      await boardsPass(f.deps, later(3_700_000));
      const funding = String(f.bots.find((b) => b.name === "Funding")?.instructions);
      expect(funding).toContain(says);
      expect(funding).not.toContain(says === INVESTORS_OPEN ? INVESTORS_CLOSED : INVESTORS_OPEN);
      expect(f.bots.filter((b) => /investor/.test(String(b.instructions)))).toHaveLength(1);
    }
  });

  it("a sitting that wrote no minutes closes after its time without posting an empty note", async () => {
    const f = fakeDeps({ notes: { [`cos:${BOARD_CALLS_PATH}`]: "advisory: revenue down 18%" } });
    await boardsPass(f.deps, WED);
    await boardsPass(f.deps, later(3_700_000));
    expect((await boardsPass(f.deps, later(3_700_000 + SITTING_MAX_MS + 60_000))).closed).toBe(1);
    expect(f.posted).toEqual([]);
  });

  it("closes once minutes and every proxy report are in: reports go to each permanent Stick's memory only", async () => {
    const f = fakeDeps({ notes: { [`cos:${BOARD_CALLS_PATH}`]: "advisory: revenue down 18%" } });
    await boardsPass(f.deps, WED);
    expect(f.started.map((s) => s.id).sort()).toEqual(["cos", "mw"]);
    await boardsPass(f.deps, later(3_700_000)); // briefing time up: seated anyway
    const s = f.sittings[f.sittings.length - 1]!;
    const seats = s.seats as Record<string, string>;
    f.setNote(`${seats.chair}:${MINUTES_PATH}`, "1. Advice: chase the three lapsed customers.");
    f.setNote(`${seats.chief}:${PROXY_REPORT_PATH}`, "Board leaned to price cuts; you owe a pricing note.");
    expect((await boardsPass(f.deps, later(4_000_000))).closed).toBe(0); // Market watch's proxy has not reported
    f.setNote(`${seats.market}:${PROXY_REPORT_PATH}`, "Board wants weekly fuel prices.");
    expect((await boardsPass(f.deps, later(4_300_000))).closed).toBe(1);
    expect(f.posted[0]).toContain("chase the three lapsed customers");
    expect(f.posted.join("")).not.toMatch(/pricing note|fuel prices/);
    expect(f.notes[`cos:${BOARD_REPORTS_PATH}`]!.content).toContain("you owe a pricing note");
    expect(f.notes[`mw:${BOARD_REPORTS_PATH}`]!.content).toContain("weekly fuel prices");
    // Destroy means delete (Ray 2026-12-12): the sitting's Sticks are gone, group rows first; Market watch stays.
    expect(f.bots.map((b) => b.id)).toEqual(["mw"]);
    expect(f.memberDeletes.length).toBeGreaterThan(0);
  });

  it("extra advisory sittings are at most one every 3 days", async () => {
    const f = fakeDeps({
      notes: { [`cos:${BOARD_CALLS_PATH}`]: "advisory: again" },
      sittings: [{ id: "x", space_id: "s1", board: "advisory", reason: "r", regular: false, seats: {}, proxies: {}, phase: "sitting", opened_at: new Date("2026-12-15T10:00:00Z"), closed_at: new Date("2026-12-15T11:00:00Z"), minutes: "m" }],
    });
    expect((await boardsPass(f.deps, WED)).opened).toBe(0);
  });

  it("every brief carries the board rule; no branding slips", () => {
    expect(briefPrompt("owner")).toContain(boardCallRule());
    expect(briefPrompt("shareholders")).toContain(boardCallRule());
    const all = [...SEATS.advisory, ...SEATS.directors].map((s) => s.card).join(" ") + proxyCard("market", "m", "") + MARKET_WATCH_INSTRUCTIONS +
      sittingPrompt({ board: "directors", reason: "r", agenda: "1. x", operator: true, members: [] });
    expect(all).not.toMatch(/ROKCT|Rakazo/);
  });
});

describe("boards sit only once the business finished onboarding (Ray 2026-12-18)", () => {
  const MONDAY = new Date("2026-12-14T05:00:00Z"); // the advisory board's regular sitting is due

  it("no sitting while onboarding waits, with one note; sits once it is done", async () => {
    const f = fakeDeps({ onboarding: "waiting", notes: { [`cos:${BOARD_CALLS_PATH}`]: "directors: buy a second truck" } });
    expect((await boardsPass(f.deps, MONDAY)).opened).toBe(0);
    expect(f.started).toEqual([]);
    expect(f.posted).toEqual([ONBOARDING_WAIT_NOTE]);
    expect(f.notes[`cos:${BOARD_CALLS_PATH}`]!.content).toBe(""); // calls made before onboarding are not kept
    await boardsPass(f.deps, new Date(MONDAY.getTime() + 900_000));
    expect(f.posted).toHaveLength(1); // the note comes once
    f.setOnboarding("done");
    expect((await boardsPass(f.deps, new Date(MONDAY.getTime() + 1_800_000))).opened).toBe(1);
    expect(f.posted).toHaveLength(1);
  });

  it("when Pulsar cannot say, no new sitting and no note; an open sitting still closes", async () => {
    const f = fakeDeps({ onboarding: "unknown" });
    expect((await boardsPass(f.deps, MONDAY)).opened).toBe(0);
    expect(f.posted).toEqual([]);
    const g = fakeDeps({ onboarding: "waiting", sittings: [{ id: "a1", space_id: "s1", board: "advisory", reason: "weekly", regular: true, seats: {}, proxies: {}, phase: "sitting", opened_at: new Date("2026-12-14T01:00:00Z"), seated_at: new Date("2026-12-14T01:00:00Z"), closed_at: null, minutes: null }] });
    expect((await boardsPass(g.deps, MONDAY)).closed).toBe(1);
  });

  it("the note names what waits and what keeps running, with no engine name", () => {
    expect(ONBOARDING_WAIT_NOTE).toContain("finished onboarding");
    expect(ONBOARDING_WAIT_NOTE).toContain("Friday report keep coming");
    expect(ONBOARDING_WAIT_NOTE).not.toMatch(/ROKCT|Rakazo|bot/i);
  });
});

describe("the chief of staff speaks about board meetings, never the senior chief of staff (Ray 2026-12-26)", () => {
  const MONDAY = new Date("2026-12-14T05:00:00Z"); // the advisory board's regular sitting is due

  it("the hub team has no board: no sitting and no word about one, whatever its onboarding says", async () => {
    for (const onboarding of ["done", "waiting", "unknown"] as const) {
      const f = fakeDeps({ business: false, onboarding, notes: { [`cos:${BOARD_CALLS_PATH}`]: "directors: buy a second truck" } });
      expect(await boardsPass(f.deps, MONDAY)).toEqual({ opened: 0, closed: 0 });
      expect(f.started).toEqual([]);
      expect(f.posted).toEqual([]);
    }
  });

  it("a sitting the hub team still had open ends with nothing posted, and its members go", async () => {
    const f = fakeDeps({ notes: { [`cos:${BOARD_CALLS_PATH}`]: "advisory: revenue down 18%" } });
    await boardsPass(f.deps, WED);
    await boardsPass(f.deps, later(3_700_000));
    const s = f.sittings[f.sittings.length - 1]!;
    f.setNote(`${(s.seats as Record<string, string>).chair}:${MINUTES_PATH}`, "1. Advice: chase the three lapsed customers.");
    expect(await boardsPass({ ...f.deps, business: async () => false }, later(4_000_000))).toEqual({ opened: 0, closed: 1 });
    expect(f.posted).toEqual([]);
    expect(f.bots.map((b) => b.id)).toEqual(["mw"]);
    expect(s.closed_at).toEqual(later(4_000_000));
  });

  it("with both teams in one pass, only the business's chief of staff hears of its board", async () => {
    const f = fakeDeps({ onboarding: "waiting" });
    const heard: string[] = [];
    const hub = { id: "senior", spaceId: "hub", userId: "u1" };
    await boardsPass({ ...f.deps, leads: async () => [hub, lead], business: async (l) => l.spaceId !== "hub", postNote: async (l) => { heard.push(l.id); } }, MONDAY);
    expect(heard).toEqual(["cos"]);
  });
});

describe("a board pauses after sittings that wrote no minutes (Ray 2026-12-18)", () => {
  const day = 86_400_000;
  const failed = (id: string, closed: string) => ({ id, space_id: "s1", board: "directors", reason: "r", regular: false, seats: {}, proxies: {}, phase: "sitting", opened_at: new Date(new Date(closed).getTime() - 3 * 3_600_000), closed_at: new Date(closed), minutes: `Board of directors sat for: r. ${NO_MINUTES}` });

  it("knows a failed sitting from one with minutes or still sitting", () => {
    expect(sittingFailed({ closed_at: new Date(), minutes: `Advisory board sat for: x. ${NO_MINUTES}` })).toBe(true);
    expect(sittingFailed({ closed_at: new Date(), minutes: "1. Advice: chase lapsed customers." })).toBe(false);
    expect(sittingFailed({ closed_at: null, minutes: null })).toBe(false);
    expect(sittingFailed({ closed_at: new Date(), minutes: null })).toBe(false); // closed before the filler line existed
  });

  it("waits 7 days after one failure, 14 after two, 28 at most; a sitting with minutes ends the pause", () => {
    const at = (d: string) => ({ closed_at: new Date(d), minutes: `x. ${NO_MINUTES}` });
    expect(pausedUntil([])).toBeUndefined();
    expect(pausedUntil([at("2026-12-10T00:00:00Z")])).toEqual(new Date("2026-12-17T00:00:00Z"));
    expect(pausedUntil([at("2026-12-10T00:00:00Z"), at("2026-12-09T00:00:00Z")])).toEqual(new Date("2026-12-24T00:00:00Z"));
    const many = Array.from({ length: 6 }, (_, i) => at(`2026-12-${String(10 - i).padStart(2, "0")}T00:00:00Z`));
    expect(pausedUntil(many)).toEqual(new Date(new Date("2026-12-10T00:00:00Z").getTime() + 28 * day));
    expect(pausedUntil([{ closed_at: new Date("2026-12-10T00:00:00Z"), minutes: "1. Approved." }, at("2026-12-09T00:00:00Z")])).toBeUndefined();
    expect(pausedUntil([{ closed_at: null, minutes: null }, at("2026-12-10T00:00:00Z")])).toEqual(new Date("2026-12-17T00:00:00Z"));
  });

  it("a called directors' sitting does not open again the next day after one that wrote no minutes", async () => {
    const f = fakeDeps({ notes: { [`cos:${BOARD_CALLS_PATH}`]: "directors: approve the new van" }, sittings: [failed("d1", "2026-12-15T09:00:00Z")] });
    expect((await boardsPass(f.deps, WED)).opened).toBe(0);
    expect(f.started).toEqual([]);
  });

  it("sits again once the pause is over", async () => {
    const f = fakeDeps({ notes: { [`cos:${BOARD_CALLS_PATH}`]: "directors: approve the new van" }, sittings: [failed("d1", "2026-12-08T09:00:00Z")] });
    expect((await boardsPass(f.deps, new Date(new Date("2026-12-08T09:00:00Z").getTime() + FAILED_PAUSE_MS + 60_000))).opened).toBe(1);
  });

  it("the failed sitting itself is recorded with the line the pause looks for", async () => {
    const f = fakeDeps({ notes: { [`cos:${BOARD_CALLS_PATH}`]: "advisory: revenue down 18%" } });
    await boardsPass(f.deps, WED);
    await boardsPass(f.deps, later(3_700_000));
    await boardsPass(f.deps, later(3_700_000 + SITTING_MAX_MS + 60_000));
    const s = f.sittings[f.sittings.length - 1]!;
    expect(sittingFailed(s as { closed_at: Date; minutes: string })).toBe(true);
  });
});

describe("sitting Sticks left archived by older sittings", () => {
  it("are deleted on the next pass; other archived Sticks are kept", async () => {
    const f = fakeDeps();
    f.bots.push({ id: "old-chair", spawnKey: "sticks-board:x:chair", archived: true }, { id: "kept", spawnKey: "other", archived: true });
    await boardsPass(f.deps, WED);
    expect(f.bots.some((b) => b.id === "old-chair")).toBe(false);
    expect(f.bots.some((b) => b.id === "kept")).toBe(true);
  });
});

describe("meeting costs (Ray 2026-12-12)", () => {
  it("sums the members' credit runs and reports credits per sitting", async () => {
    const { sittingMicros, meetingCosts } = await import("./boards.js");
    const seen: string[] = [];
    const q: SqlQuery = async (sql, args) => {
      seen.push(sql);
      if (sql.includes("SUM(r.used_micros)")) return [{ used: ((args?.[0] ?? []) as string[]).length * 25_000 }];
      if (sql.includes("FROM sticks_board_sittings")) return [
        { id: "a", board: "advisory", reason: "sales dip", opened_at: "2026-12-10T08:00:00Z", closed_at: "2026-12-10T09:00:00Z", used_micros: 125_001, seats: { chair: "s-chair", chief: "s-cos" } },
        { id: "b", board: "directors", reason: "quarterly", opened_at: "2026-12-11T08:00:00Z", closed_at: null, used_micros: null },
      ];
      return [];
    };
    expect(await sittingMicros(q, ["x", "y"])).toBe(50_000);
    expect(await sittingMicros(q, [])).toBe(0);
    const m = await meetingCosts(q, "s1", 30, new Date("2026-12-12T00:00:00Z"));
    expect(m.map((r) => [r.title, r.credits])).toEqual([["Advisory board", 13], ["Board of directors", null]]);
    expect(m[0]!.attendees).toEqual([{ id: "s-chair", name: "Advisory chair" }, { id: "s-cos", name: "Chief of staff (proxy)" }]);
    expect(m[1]!.attendees).toEqual([]);
  });
});

describe("sittings closed before costs were recorded", () => {
  it("are costed once from their Sticks' runs, including runs matched through sticks_credit_run_bots", async () => {
    const f = fakeDeps();
    const base = f.deps.query;
    const updates: unknown[][] = [];
    f.deps.query = async (sql, v = []) => {
      if (sql.startsWith("SELECT id, seats FROM sticks_board_sittings WHERE closed_at IS NOT NULL AND used_micros IS NULL")) return [{ id: "old", seats: { chair: "c1", finance: "f1" } }];
      if (sql.includes("SUM(r.used_micros)")) {
        expect(sql).toContain("sticks_credit_run_bots");
        return [{ used: 40_000 }];
      }
      if (sql.startsWith("UPDATE sticks_board_sittings SET used_micros")) { updates.push(v); return []; }
      return base(sql, v);
    };
    await boardsPass(f.deps, WED);
    expect(updates).toEqual([["old", 40_000]]);
  });
});
