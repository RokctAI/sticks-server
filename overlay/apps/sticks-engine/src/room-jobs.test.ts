import { describe, expect, it } from "vitest";
import { toolRequiresApproval, toolResultTaintsRun } from "../../../packages/core/src/runs/action-approval.ts";
import type { DutyState } from "./duty.js";
import { askChief, BUSINESS_JOB_PATH, businessJob, type BusinessJobDeps, jobPrompt, NOT_THE_CHIEF, ONLY_WHEN_ASKED, readJob, ROOMS_ONLY } from "./room-jobs.js";
import type { RoomDeps } from "./rooms.js";
import { hiddenStickTools, stickToolRequest } from "./stick-tools.js";

const JOB = { site: "cortex.usesticks.com", job: "J-1", try: 1, user: "Ray@Hub.test", task: "Supacharge has a job for this one.\nTitle: Posts for the opening" };
type Bot = { id: string; userId: string; description?: string; spawnKey?: string };
const CHIEF: Bot = { id: "chief", userId: "ray", description: "Chief of Staff" };
const MARKETER: Bot = { id: "marketer", userId: "ray", description: "Marketer" };
const working: DutyState = { on_duty: true, state: "working", reason: null, until: null };

function world(team: Bot[], more: Partial<RoomDeps> = {}) {
  const calls: Array<{ org: unknown; call: unknown }> = [];
  const started: Array<{ id: string; prompt: string }> = [];
  const deps: RoomDeps = {
    query: async (text: string, v: unknown[] = []) => {
      if (text.startsWith("CREATE TABLE") || text.includes("interval '120 days'")) return [];
      if (text.includes("FROM bots b JOIN spaces"))
        return team.map((b) => ({ spaceId: "s", spawnKey: null, description: null, parentBotId: null, parentKey: null, parentDescription: null, ...b }));
      const same = (c: (typeof calls)[number]) => c.org === v[0] && c.call === v[1];
      if (text.startsWith("SELECT bot_id FROM sticks_room_calls")) return calls.filter(same);
      if (text.startsWith("INSERT INTO sticks_room_calls")) {
        if (calls.some(same)) return [];
        calls.push({ org: v[0], call: v[1] });
        return [{ bot_id: v[2] }];
      }
      if (text.startsWith("DELETE FROM sticks_room_calls WHERE org_id")) return calls.splice(calls.findIndex(same), 1);
      throw new Error(`unexpected query: ${text}`);
    },
    isOwner: async () => false, // an administrator of the platform's own businesses is no owner in them
    held: () => false,
    duty: async () => working,
    personName: async (_stick, userId) => `${userId}@hub.test`,
    hasAccount: async () => true,
    startStick: async (s, prompt) => void started.push({ id: s.id, prompt }),
    postNote: async () => undefined,
    ...more,
  };
  return { deps, started };
}
const give = (deps: RoomDeps, more: Record<string, unknown> = {}) => askChief(deps, "cortex", readJob({ ...JOB, ...more })!);

describe("a job from another business of the same owner (queue item 1004)", () => {
  it("is read only when it is whole", () => {
    expect(readJob(JOB)).toEqual({ job: "J-1", try: 1, user: "ray@hub.test", task: JOB.task, title: "", credits: 200 });
    expect(readJob({ ...JOB, title: "Posts for\nthe week", credits: 500 })).toMatchObject({ title: "Posts for the week", credits: 500 });
    for (const credits of [0, -1, "500", 1e9, null]) expect(readJob({ ...JOB, credits })!.credits).toBe(200); // never without a limit
    expect(readJob({ ...JOB, task: "x".repeat(19_000) })).toBeDefined(); // a long brief with the last work and the change
    for (const wrong of [{ job: "" }, { job: 'x"y' }, { user: " " }, { try: 0 }, { try: "1" }, { task: " " }, { task: "x".repeat(20_001) }]) {
      expect(readJob({ ...JOB, ...wrong }), JSON.stringify(wrong).slice(0, 40)).toBeUndefined();
    }
  });

  it("goes to that person's chief of staff, once for each try", async () => {
    const { deps, started } = world([MARKETER, { id: "somebody-elses", userId: "ann", description: "Chief of Staff" }, CHIEF]);
    expect(await Promise.all([give(deps), give(deps)])).toEqual([{ status: "woken" }, { status: "woken" }]);
    expect(started.map((s) => s.id)).toEqual(["chief"]);
    await give(deps, { try: 2 });
    expect(started.map((s) => s.id)).toEqual(["chief", "chief"]);
  });

  it("starts through its credits where the engine counts them", async () => {
    const { deps, started } = world([CHIEF]);
    const begun: unknown[] = [];
    await askChief(deps, "cortex", readJob({ ...JOB, title: "Posts", credits: 100 })!, { begin: async (...a) => void begun.push(a) });
    expect(started).toEqual([]);
    expect(begun).toEqual([["cortex", expect.objectContaining({ id: "chief" }), "J-1", "Posts", 100, expect.stringContaining("about 100 AI credits")]]);
  });

  it("nobody without a chief of staff of theirs, later while nothing may start", async () => {
    expect(await give(world([MARKETER]).deps)).toEqual({ status: "nobody" });
    expect(await give(world([{ ...CHIEF, userId: "ann" }]).deps)).toEqual({ status: "nobody" });
    // The hub's senior chief of staff is in Sticks Platforms' organization and does none of its jobs.
    expect(await give(world([{ ...CHIEF, spawnKey: "sticks-hub-senior-chief-of-staff" }]).deps)).toEqual({ status: "nobody" });
    for (const more of [{ held: () => true }, { hasAccount: async () => false }, { duty: async () => ({ ...working, on_duty: false }) }]) {
      const w = world([CHIEF], more);
      expect(await give(w.deps)).toEqual({ status: "later" });
      expect(w.started).toEqual([]);
    }
  });

  it("is tried again when the Stick did not start", async () => {
    let fail = true;
    const w = world([CHIEF], { startStick: async () => { if (fail) throw new Error("no"); } });
    await expect(give(w.deps)).rejects.toThrow("no");
    fail = false;
    expect(await give(w.deps)).toEqual({ status: "woken" });
  });

  it("asks for a draft, handed in whole, and for nothing to go out", () => {
    const prompt = jobPrompt(readJob(JOB)!);
    for (const part of [JOB.task, 'do "hand_in", job "J-1"', "nobody posts, publishes, sends or pays", "make up none", "name their paths in files"]) expect(prompt).toContain(part);
  });
});

describe("business_job", () => {
  const asked: Array<{ stick: string; who: string | undefined; cmd: string; payload: unknown }> = [];
  const written: Array<[string, string]> = [];
  const deps = (answer: unknown, more: Partial<BusinessJobDeps> = {}): BusinessJobDeps => ({
    isChief: async (s) => s === "chief",
    mayBrief: async (s) => s === "brand",
    gateway: async (stick, who) => async (cmd, payload) => {
      asked.push({ stick, who, cmd, payload });
      return typeof answer === "function" ? answer(cmd, payload) : answer;
    },
    readFile: async (_stick, path) => {
      if (!path.startsWith("work/")) throw new Error("no such file");
      return path.includes("big") ? new Uint8Array(8 * 1024 * 1024) : new TextEncoder().encode(path);
    },
    writeFile: async (_stick, path, bytes) => void written.push([path, new TextDecoder().decode(bytes)]),
    ...more,
  });
  const last = () => asked.at(-1);
  const all = (n: number) => asked.slice(-n).map((a) => a.cmd.replace("api.rooms.", ""));
  const BRIEF = { do: "brief", to: "Cortex Agency", title: "Posts", text: "Three posts." };

  it("keeps a brief for the owner, and says nothing went over", async () => {
    const r = await businessJob(deps({ draft: "D-1", title: "Posts" }), "chief", undefined, { ...BRIEF, needed: "2026-12-30", job: "x" });
    expect(r).toMatchObject({ status: 200, body: { written: true, note: expect.stringContaining("Nothing went over yet") } });
    expect(last()).toEqual({ stick: "chief", who: undefined, cmd: "api.rooms.write_brief", payload: { to: "Cortex Agency", title: "Posts", text: "Three posts.", needed: "2026-12-30" } });
  });

  it("says that a brief went over where the owner lets it", async () => {
    const r = await businessJob(deps({ job: "J-9", sent: 1 }), "chief", undefined, BRIEF);
    expect(r).toMatchObject({ status: 200, body: { sent: true, job: "J-9", note: expect.stringContaining("It went over") } });
    expect(r.body).not.toHaveProperty("written");
  });

  it("the Stick for the brand briefs and reads, but hands no work in; another Stick does nothing", async () => {
    expect((await businessJob(deps({ draft: "D-1" }), "brand", undefined, BRIEF)).status).toBe(200);
    expect((await businessJob(deps({ said: [] }), "brand", "ray@x.co", { do: "read", job: "J-1" })).status).toBe(200);
    const before = asked.length;
    expect((await businessJob(deps({ job: "J-1" }), "brand", undefined, { do: "hand_in", job: "J-1", text: "Done." })).status).toBe(403);
    expect((await businessJob(deps({ draft: "D-1" }), "sales", undefined, BRIEF)).status).toBe(403);
    expect(asked.length).toBe(before);
  });

  it("hands the work in", async () => {
    expect(await businessJob(deps({ job: "J-1" }), "chief", undefined, { do: "hand_in", job: "J-1", text: "1. We open." })).toMatchObject({ status: 200, body: { handed_in: true } });
    expect(last()).toMatchObject({ cmd: "api.rooms.hand_in_work", payload: { job: "J-1", text: "1. We open." } });
  });

  it("files go along by their path: each is put ready, then named", async () => {
    let n = 0;
    const pulsar = (cmd: string) => (cmd.endsWith("add_work_file") ? { file: `F-${++n}`, name: "x" } : { job: "J-1", draft: "D-1" });
    expect((await businessJob(deps(pulsar), "chief", undefined, { do: "hand_in", job: "J-1", text: "Done.", files: ["work/a.png", "work/b.pdf"] })).status).toBe(200);
    expect(all(3)).toEqual(["add_work_file", "add_work_file", "hand_in_work"]);
    expect(asked.at(-3)!.payload).toEqual({ name: "a.png", data: Buffer.from("work/a.png").toString("base64") });
    expect(last()!.payload).toEqual({ job: "J-1", text: "Done.", files: ["F-1", "F-2"] });
    expect((await businessJob(deps(pulsar), "chief", undefined, { ...BRIEF, files: ["work/logo.png"] })).status).toBe(200);
    expect(last()).toMatchObject({ cmd: "api.rooms.write_brief", payload: { files: ["F-3"] } });
  });

  it("a file that can't go along stops the work and says which", async () => {
    const pulsar = (cmd: string) => (cmd.endsWith("add_work_file") ? { status: "error", message: "Only pictures and PDF." } : { job: "J-1" });
    const say = async (files: string[]) => (await businessJob(deps(pulsar), "chief", undefined, { do: "hand_in", job: "J-1", text: "Done.", files })).body.error;
    expect(await say(["other/a.png"])).toContain("no file a.png");
    expect(await say(["work/big.png"])).toContain("over 7 MB");
    expect(await say(["work/a.exe"])).toBe("a.exe: Only pictures and PDF. Nothing was done.");
    expect(await say(Array(6).fill("work/a.png"))).toContain("5 files");
    expect(asked.some((a) => a.cmd.endsWith("hand_in_work") && (a.payload as { files?: unknown[] }).files?.length === 0)).toBe(false);
    expect(last()!.cmd).toBe("api.rooms.add_work_file");
  });

  it("puts the files of a job in a folder of its own, under plain names", async () => {
    const list = [{ file: "F-1" }, { file: "F-2" }, { file: "F-3" }];
    const names: Record<string, string> = { "F-1": "logo.png", "F-2": "../../logo.png", "F-3": "logo.png" };
    const pulsar = (_cmd: string, p: { file?: string }) => (p.file ? { name: names[p.file], data: Buffer.from(p.file).toString("base64") } : { files: list });
    written.length = 0;
    const r = await businessJob(deps(pulsar), "chief", undefined, { do: "files", job: "20261226-0011aabb", into: "bots/chief/from-other-businesses" });
    expect(r.status).toBe(200);
    expect(written.map(([p]) => p)).toEqual(["logo.png", "2 logo.png", "3 logo.png"].map((n) => `bots/chief/from-other-businesses/0011aabb/${n}`));
    expect((r.body.files as string[])[0]).toBe("from-other-businesses/0011aabb/logo.png");
    written.length = 0;
    for (const into of [undefined, "../from-other-businesses", "home"]) expect((await businessJob(deps(pulsar), "chief", undefined, { do: "files", job: "J-1", into })).status).toBe(400);
    expect((await businessJob(deps({ status: "error", message: "Only when asked." }), "chief", undefined, { do: "files", job: "J-1", into: "from-other-businesses" })).body.error).toBe("Only when asked.");
    expect(written).toEqual([]);
  });

  it("reads only on somebody's word, and passes on who asked", async () => {
    const before = asked.length;
    for (const body of [{ do: "list" }, { do: "read", job: "J-1" }]) expect(await businessJob(deps({ jobs: [] }), "chief", "", body)).toEqual({ status: 403, body: { error: ONLY_WHEN_ASKED } });
    expect(asked).toHaveLength(before);
    expect(await businessJob(deps({ jobs: [], businesses: [] }), "chief", "ray@hub.test", { do: "list" })).toMatchObject({ status: 200, body: { note: ROOMS_ONLY } });
    expect(last()).toMatchObject({ who: "ray@hub.test", cmd: "api.rooms.read_jobs", payload: {} });
    expect((await businessJob(deps({ job: "J-1", said: [] }), "chief", "ray@hub.test", { do: "read", job: "J-1" })).status).toBe(200);
    expect(last()).toMatchObject({ payload: { job: "J-1" } });
  });

  it("is the chief of staff's alone, and wants every part", async () => {
    const before = asked.length;
    expect(await businessJob(deps({}), "marketer", "ray@hub.test", BRIEF)).toEqual({ status: 403, body: { error: NOT_THE_CHIEF } });
    for (const body of [{}, { do: "send" }, { ...BRIEF, to: "" }, { ...BRIEF, text: " " }, { do: "hand_in", job: "J-1" }, { do: "hand_in", text: "x" }]) {
      expect((await businessJob(deps({}), "chief", "ray@hub.test", body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await businessJob(deps({}, { gateway: async () => undefined }), "chief", undefined, BRIEF)).status).toBe(503);
    expect(asked).toHaveLength(before);
  });

  it("passes a refusal on in the business's own words", async () => {
    expect(await businessJob(deps({ message: "There is no open room with that business." }), "chief", undefined, BRIEF)).toEqual({ status: 400, body: { error: "There is no open room with that business." } });
    const dead = deps({}, { gateway: async () => async () => { throw new Error("down"); } });
    expect((await businessJob(dead, "chief", undefined, BRIEF)).status).toBe(400);
  });

  it("is always there, asks no card of its own, and what it reads counts as from outside", () => {
    expect(hiddenStickTools(new Set())).not.toContain("business_job");
    expect(stickToolRequest("business_job", BRIEF, { stickId: "chief", threadId: "t" }, new Set())).toMatchObject({ method: "POST", path: BUSINESS_JOB_PATH });
    expect(toolRequiresApproval("business_job", false)).toBe(false);
    expect(toolResultTaintsRun("business_job")).toBe(true);
  });
});
