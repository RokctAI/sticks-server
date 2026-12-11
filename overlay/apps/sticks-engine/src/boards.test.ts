import { describe, expect, it } from "vitest";
import {
  ADVISORY_SEATS, BOARD_CALLS_PATH, BOARD_REPORTS_PATH, BRIEF_FOR_BOARD_PATH, DELEGATE_REPORT_PATH, DELEGATE_SEAT,
  DIRECTOR_SEATS, MINUTES_PATH, SEATS, boardCallRule, boardsPass, parseCalls, regularDue, sittingPrompt, type BoardDeps,
} from "./boards.js";
import { briefPrompt } from "./lead-stick.js";

const TZ = "Africa/Johannesburg";
const lead = { id: "cos", spaceId: "s1", userId: "u1" };

type Row = Record<string, unknown>;
function fakeDeps(opts: { notes?: Record<string, string>; sittings?: Row[] } = {}) {
  const notes: Record<string, string> = { ...(opts.notes ?? {}) };
  // The directors already sat this quarter, so only what a test calls opens.
  const sittings: Row[] = [
    { id: "q4", space_id: "s1", board: "directors", reason: "quarterly", regular: true, seats: {}, opened_at: new Date("2026-10-01T06:00:00Z"), closed_at: new Date("2026-10-01T08:00:00Z"), minutes: null },
    ...(opts.sittings ?? []),
  ];
  const bots: Row[] = [];
  const started: Array<{ id: string; prompt: string }> = [];
  const posted: string[] = [];
  const query = async (text: string, v: unknown[] = []) => {
    if (text.startsWith("SELECT content FROM memory_documents")) return notes[`${v[0]}:${v[1]}`] !== undefined ? [{ content: notes[`${v[0]}:${v[1]}`] }] : [];
    if (text.startsWith("UPDATE memory_documents SET content = ''")) { notes[`${v[0]}:${v[2]}`] = ""; return []; }
    if (text.startsWith("INSERT INTO memory_documents")) { notes[`${v[3]}:${v[4]}`] = String(v[5]); return []; }
    if (text.startsWith("SELECT * FROM sticks_board_sittings")) return [...sittings].reverse();
    if (text.startsWith("SELECT minutes FROM sticks_board_sittings")) return sittings.filter((s) => s.minutes && s.board === v[1]).slice(-1);
    if (text.startsWith("INSERT INTO sticks_board_sittings")) { sittings.push({ id: v[0], space_id: v[1], board: v[2], reason: v[3], regular: v[4], seats: JSON.parse(String(v[5])), opened_at: v[6], closed_at: null, minutes: null }); return []; }
    if (text.startsWith("UPDATE sticks_board_sittings")) { const s = sittings.find((x) => x.id === v[0])!; s.closed_at = v[1]; s.minutes = v[2]; return []; }
    if (text.startsWith("INSERT INTO bots")) { bots.push({ id: v[0], name: v[3], instructions: v[5], archived: false }); return []; }
    if (text.startsWith(`UPDATE bots SET "archivedAt"`)) { for (const b of bots) if ((v[0] as string[]).includes(String(b.id))) b.archived = true; return []; }
    return [];
  };
  const deps: BoardDeps = {
    query,
    leads: async () => [lead],
    isOperator: async () => true,
    startStick: async (s, prompt) => { started.push({ id: s.id, prompt }); },
    postNote: async (_s, text) => { posted.push(text); },
    timezone: TZ,
  };
  return { deps, notes, sittings, bots, started, posted };
}

describe("two boards (Ray 2026-12-11)", () => {
  it("advisory sits weekly on Monday morning; directors once a quarter", () => {
    const monday = new Date("2026-12-14T05:00:00Z"); // 07:00 SAST Monday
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

  it("the seats match the agreed boards, each with a delegate for the chief of staff", () => {
    expect(ADVISORY_SEATS.map((s) => s.name)).toEqual(["Advisory chair", "Market watch", "Customers & sales", "Funding", "Sector expert"]);
    expect(DIRECTOR_SEATS.map((s) => s.name)).toEqual(["Board chair", "Finance & audit", "Risk & compliance"]);
    expect(SEATS.advisory).toContain(DELEGATE_SEAT);
    expect(SEATS.directors).toContain(DELEGATE_SEAT);
    expect(DIRECTOR_SEATS[0]!.card).toContain("not the legal board");
  });

  it("a called sitting seats fresh members, the delegate carries the brief, and the chair gets last minutes", async () => {
    const f = fakeDeps({
      notes: { [`cos:${BOARD_CALLS_PATH}`]: "directors: buy a second truck", [`cos:${BRIEF_FOR_BOARD_PATH}`]: "We want the truck; cash R400k." },
      sittings: [{ id: "old", space_id: "s1", board: "directors", reason: "q", regular: true, seats: {}, opened_at: new Date("2026-12-01T06:00:00Z"), closed_at: new Date("2026-12-01T08:00:00Z"), minutes: "Agreed: cut costs." }],
    });
    const r = await boardsPass(f.deps, new Date("2026-12-16T10:00:00Z")); // Wednesday: no regular sitting
    expect(r.opened).toBe(1);
    expect(f.bots.map((b) => b.name)).toEqual([...DIRECTOR_SEATS.map((s) => s.name), DELEGATE_SEAT.name]);
    expect(String(f.bots.find((b) => b.name === DELEGATE_SEAT.name)!.instructions)).toContain("We want the truck");
    expect(f.started[0]!.prompt).toContain("buy a second truck");
    expect(f.started[0]!.prompt).toContain("Agreed: cut costs.");
    expect(String(f.bots.find((b) => b.name === DELEGATE_SEAT.name)!.instructions)).toContain("Stick cos");
    expect(f.notes[`cos:${BOARD_CALLS_PATH}`]).toBe("");
  });

  it("closes once minutes and the delegate's report are in: minutes to chat, report to memory only, members archived", async () => {
    const f = fakeDeps({ notes: { [`cos:${BOARD_CALLS_PATH}`]: "advisory: revenue down 18%" } });
    const t0 = new Date("2026-12-16T10:00:00Z");
    await boardsPass(f.deps, t0);
    const s = f.sittings[f.sittings.length - 1]!;
    const seats = s.seats as Record<string, string>;
    f.notes[`${seats.chair}:${MINUTES_PATH}`] = "Advice: chase the three lapsed customers.";
    expect((await boardsPass(f.deps, new Date(t0.getTime() + 600_000))).closed).toBe(0); // report still missing
    f.notes[`${seats.delegate}:${DELEGATE_REPORT_PATH}`] = "Board leaned to price cuts; you owe a pricing note.";
    expect((await boardsPass(f.deps, new Date(t0.getTime() + 1_200_000))).closed).toBe(1);
    expect(f.posted[0]).toContain("chase the three lapsed customers");
    expect(f.posted.join("")).not.toContain("you owe a pricing note");
    expect(f.notes[`cos:${BOARD_REPORTS_PATH}`]).toContain("you owe a pricing note");
    expect(f.bots.every((b) => b.archived)).toBe(true);
  });

  it("extra advisory sittings are at most one every 3 days", async () => {
    const f = fakeDeps({
      notes: { [`cos:${BOARD_CALLS_PATH}`]: "advisory: again" },
      sittings: [{ id: "x", space_id: "s1", board: "advisory", reason: "r", regular: false, seats: {}, opened_at: new Date("2026-12-15T10:00:00Z"), closed_at: new Date("2026-12-15T11:00:00Z"), minutes: "m" }],
    });
    expect((await boardsPass(f.deps, new Date("2026-12-16T10:00:00Z"))).opened).toBe(0);
  });

  it("every brief carries the board rule; no branding slips", () => {
    expect(briefPrompt("owner")).toContain(boardCallRule());
    expect(briefPrompt("shareholders")).toContain(boardCallRule());
    const all = [...SEATS.advisory, ...SEATS.directors].map((s) => s.card).join(" ") + sittingPrompt({ board: "directors", reason: "r", operator: true, members: [] });
    expect(all).not.toMatch(/ROKCT|Rakazo/);
  });
});
