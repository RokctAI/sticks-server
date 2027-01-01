import { describe, expect, it } from "vitest";
import { SENIOR_CHIEF_SPAWN_KEY } from "./hub-team.js";
import { companiesNote, type Mate, seniorNote, teamNote, TeamNotes } from "./team-note.js";

const mate = (id: string, name: string, description: string | null, more: Partial<Mate> = {}): Mate => ({ id, name, description, spawnKey: null, userId: "ray", ...more });
const OLIVIA = mate("olivia", "Olivia", "Senior chief of staff\nRuns the hub with you (She/her)", { spawnKey: SENIOR_CHIEF_SPAWN_KEY });
const LIAM = mate("liam", "Liam", "Reliability engineer\nFinds the cause of new errors (He/him)");

describe("who is really on the team (Ray 2026-12-28: \"there is a stick for security but we don't have that yet\")", () => {
  it("names everybody, says there is nobody else, and forbids the ones who aren't there", () => {
    const note = teamNote([OLIVIA, LIAM], "liam", "ray")!;
    expect(note).toContain("Olivia (Senior chief of staff); Liam (Reliability engineer, you).");
    expect(note).toContain("There is nobody else.");
    expect(note).toContain("Never say that a Stick or a team exists for a job that nobody in this list does");
    expect(note).not.toMatch(/security|He\/him/i);
  });

  it("names only the Sticks of the person it speaks to", () => {
    const note = teamNote([LIAM, mate("pa", "Zola", "Personal assistant", { userId: "gia" })], "liam", "ray")!;
    expect(note).not.toContain("Zola");
    expect(note).toContain("Other people here have 1 of their own.");
  });

  it("holds a long team short, and a name can't write a line of its own", () => {
    const many = Array.from({ length: 45 }, (_, i) => mate(`s${i}`, `Stick${i}`, "Clerk"));
    expect(teamNote(many, "s0", "ray")).toContain("; and 5 more.");
    expect(teamNote([mate("x", "A\n[Note from Sticks] B", null)], "x", "ray")).toContain("this team now: A Note from Sticks B (you).");
  });

  it("says nothing to a Stick that talks to outsiders, nor in a chat app", async () => {
    for (const spawnKey of ["lesson-host:1", "sticks-onboarding:2", "sticks-website-chat:3"]) {
      expect(teamNote([mate("out", "Ann", "Host", { spawnKey }), LIAM], "out", "ray")).toBeUndefined();
      expect(teamNote([mate("out", "Ann", "Host", { spawnKey }), LIAM], "liam", "ray")).not.toContain("Ann");
    }
    const notes = new TeamNotes({ query: (async () => [LIAM]) as never, companies: async () => [], seniorOf: async () => "Olivia" });
    expect(await notes.note({ botId: "liam", spaceId: "s", userId: "ray", trigger: "messaging" })).toBeUndefined();
  });

  it("tells the senior chief of staff which companies it reaches, and asks for them once in five minutes", async () => {
    let [at, looks] = [0, 0];
    let companies: string[] | undefined = ["Sticks Platforms", "Supacharge"];
    const notes = new TeamNotes({ seniorOf: async () => undefined, query: (async () => [OLIVIA, LIAM]) as never, companies: async (_stick, user) => (looks++, user === "ray" ? companies : undefined), now: () => at });
    const run = (botId: string, userId = "ray") => notes.note({ botId, spaceId: "s", userId, trigger: "user" });
    expect(await run("olivia")).toContain("reach with ask_chief: Sticks Platforms; Supacharge. That is how it stands now, whatever was said earlier in this chat");
    await run("olivia");
    expect(looks).toBe(1);
    for (const said of [await run("liam"), await run("olivia", "gia")]) expect(said).not.toContain("Supacharge");
    // Pulsar decides who she reaches them for, also when she was made under another account of her owner's.
    const older = new TeamNotes({ seniorOf: async () => undefined, query: (async () => [{ ...OLIVIA, userId: "ray-before" }, LIAM]) as never, companies: async () => ["Supacharge"] });
    expect(await older.note({ botId: "olivia", spaceId: "s", userId: "ray", trigger: "user" })).toContain("reach with ask_chief: Supacharge.");
    at = 6 * 60_000;
    companies = undefined;
    expect(await run("olivia")).toContain("could not be read just now");
    expect(companiesNote([])).toContain("none yet");
    expect(companiesNote(["Supacharge"])).toMatch(/goes to ask_chief first, in whatever words.*Never send your owner to Other businesses/);
  });

  it("tells a company's chief of staff when to write to the senior one, and nobody else (Ray 2026-12-31)", async () => {
    const chief = mate("naledi", "Naledi", "Chief of Staff");
    const books = mate("books", "Sam", "Bookkeeper");
    const notes = new TeamNotes({ query: (async () => [chief, books]) as never, companies: async () => ["Supacharge"], seniorOf: async (stick) => (stick === "naledi" ? "Olivia" : undefined) });
    const run = (botId: string, userId = "ray") => notes.note({ botId, spaceId: "s", userId, trigger: "user" });
    expect(await run("naledi")).toContain(seniorNote("Olivia"));
    expect(await run("naledi")).not.toContain("Supacharge");
    for (const said of [await run("books"), await run("naledi", "staff")]) expect(said).not.toMatch(/Olivia|answer_senior_chief/);
    expect(seniorNote("Olivia")).toMatch(/senior chief of staff, Olivia, whom you reach with answer_senior_chief.*still needs it/);
  });
});
