import { describe, expect, it } from "vitest";
import { outsideRunToolRequiresApproval, toolRequiresApproval, toolResultTaintsRun } from "../../../packages/core/src/runs/action-approval.ts";
import type { DutyState } from "./duty.js";
import { askStick, handInAnswer, questionPrompt, readNote, readQuestion, ROOM_ANSWER_PATH, type RoomDeps, tellOwner } from "./rooms.js";
import { hiddenStickTools, stickToolRequest } from "./stick-tools.js";

const ASKED = { site: "khumalo.usesticks.com", question: "Q-1", try: 1, stick: "sales", task: "Another business asks us something.\n\nTheir words:\n- What: Maize meal" };
const NOTE = { site: "khumalo.usesticks.com", note: "N-1", user: "Themba@Khumalo.test", text: "Sunny Spaza wants to work with you." };
type Bot = { id: string; userId: string; description?: string; spawnKey?: string };
const CHIEF: Bot = { id: "chief", userId: "themba", description: "Chief of Staff" };
const SALES: Bot = { id: "sales", userId: "themba", description: "Sales" };
const working: DutyState = { on_duty: true, state: "working", reason: null, until: null };

function world(team: Bot[], more: Partial<RoomDeps> = {}) {
  const calls: Array<{ org: unknown; call: unknown }> = [];
  const started: Array<{ id: string; prompt: string }> = [];
  const said: Array<{ id: string; text: string }> = [];
  const deps: RoomDeps = {
    query: async (text: string, v: unknown[] = []) => {
      if (text.startsWith("CREATE TABLE") || text.includes("interval '120 days'")) return [];
      if (text.includes("FROM bots b JOIN spaces"))
        return team.filter((b) => v[1] === undefined || b.id === v[1]).map((b) => ({ spaceId: "s", spawnKey: null, description: null, parentBotId: null, parentKey: null, parentDescription: null, ...b }));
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
    isOwner: async (_org, userId) => userId === "themba",
    held: () => false,
    duty: async () => working,
    personName: async (_stick, userId) => `${userId}@khumalo.test`,
    hasAccount: async () => true,
    startStick: async (s, prompt) => void started.push({ id: s.id, prompt }),
    postNote: async (s, text) => void said.push({ id: s.id, text }),
    ...more,
  };
  return { deps, calls, started, said };
}
const ask = (deps: RoomDeps, more: Record<string, unknown> = {}, org = "khumalo") => askStick(deps, org, readQuestion({ ...ASKED, ...more })!);
const tell = (deps: RoomDeps, more: Record<string, unknown> = {}) => tellOwner(deps, "khumalo", readNote({ ...NOTE, ...more })!);

describe("another business asks something (queue item 299)", () => {
  it("is read only when it is whole", () => {
    expect(readQuestion(ASKED)).toEqual({ question: "Q-1", try: 1, stick: "sales", task: ASKED.task });
    for (const wrong of [{ question: "" }, { question: 'x"y' }, { stick: undefined }, { try: 0 }, { try: "1" }, { task: " " }, { task: "x".repeat(4_001) }]) {
      expect(readQuestion({ ...ASKED, ...wrong }), JSON.stringify(wrong).slice(0, 40)).toBeUndefined();
    }
  });

  it("tells the Stick to look it up, hand it in, and send nothing", () => {
    const prompt = questionPrompt(readQuestion(ASKED)!);
    expect(prompt).toContain(ASKED.task);
    expect(prompt).toContain('hand_in_answer once with question "Q-1"');
    expect(prompt).toContain("Never guess a price");
    expect(prompt).toContain("don't send it any other way");
  });

  it("starts the Stick the owner picked, and only that one, once for each try", async () => {
    const { deps, started } = world([CHIEF, SALES]);
    expect(await Promise.all([ask(deps), ask(deps)])).toEqual([{ status: "woken" }, { status: "woken" }]);
    expect(await ask(deps)).toEqual({ status: "woken" });
    expect(started.map((s) => s.id)).toEqual(["sales"]);
    await ask(deps, { try: 2 });
    await ask(deps, {}, "other-business");
    expect(started).toHaveLength(3);
  });

  it("two first calls at once make the table once", async () => {
    const { deps } = world([SALES]);
    let made = 0;
    const query: RoomDeps["query"] = async (text, v) => { if (text.startsWith("CREATE TABLE")) made += 1; return deps.query(text, v); };
    await Promise.all([ask({ ...deps, query }), ask({ ...deps, query }, { question: "Q-2" })]);
    expect(made).toBe(1);
  });

  it("nobody: the Stick is gone, or works for somebody who can't send an answer", async () => {
    expect(await ask(world([CHIEF]).deps)).toEqual({ status: "nobody" });
    expect(await ask(world([{ ...SALES, userId: "staff" }]).deps)).toEqual({ status: "nobody" });
    // Somebody who runs the business without the owner's role in it: the person Pulsar names for the room.
    expect(await ask(world([{ ...SALES, userId: "staff" }]).deps, { user: "Staff@khumalo.test" })).toEqual({ status: "woken" });
    expect(await ask(world([{ ...SALES, userId: "staff" }]).deps, { user: "ann@khumalo.test" })).toEqual({ status: "nobody" });
  });

  it("later: during an update, outside its hours, or before it has its account", async () => {
    for (const more of [{ held: () => true }, { hasAccount: async () => false }, { duty: async () => ({ ...working, on_duty: false, state: "resting" }) as DutyState }]) {
      const { deps, started } = world([SALES], more);
      expect(await ask(deps)).toEqual({ status: "later" });
      expect(started).toEqual([]);
    }
  });

  it("a start that fails is not remembered as done", async () => {
    let broken = true;
    const { deps, calls } = world([SALES], { startStick: async () => { if (broken) throw new Error("no queue"); } });
    await expect(ask(deps)).rejects.toThrow("no queue");
    expect(calls).toEqual([]);
    broken = false;
    expect(await ask(deps)).toEqual({ status: "woken" });
  });
});

describe("telling the owner", () => {
  it("in the chat of their most senior Stick, once", async () => {
    const { deps, said } = world([SALES, CHIEF]);
    expect(await tell(deps)).toEqual({ status: "told" });
    expect(await tell(deps)).toEqual({ status: "told" });
    expect(said).toEqual([{ id: "chief", text: NOTE.text }]);
    expect(await tell(deps, { note: "N-2" })).toEqual({ status: "told" });
    expect(said).toHaveLength(2);
  });

  it("with no chief of staff their first Stick says it; never somebody else's", async () => {
    const plain = world([{ ...CHIEF, userId: "staff" }, SALES]);
    await tell(plain.deps);
    expect(plain.said.map((s) => s.id)).toEqual(["sales"]);
    expect(await tell(world([{ ...CHIEF, userId: "staff" }]).deps)).toEqual({ status: "nobody" });
    expect(await tell(world([CHIEF], { held: () => true }).deps)).toEqual({ status: "later" });
  });

  it("is read only when it is whole", () => {
    expect(readNote(NOTE)?.user).toBe("themba@khumalo.test");
    for (const wrong of [{ note: "" }, { user: " " }, { text: "" }, { text: "x".repeat(401) }]) expect(readNote({ ...NOTE, ...wrong })).toBeUndefined();
  });
});

describe("the Stick hands its answer in", () => {
  const world = (out: unknown) => {
    const sent: Array<{ stick: string; cmd: string; payload: unknown }> = [];
    return { sent, gateway: async (stick: string) => async (cmd: string, payload: Record<string, unknown>) => { sent.push({ stick, cmd, payload }); if (out instanceof Error) throw out; return out; } };
  };

  it("Pulsar keeps it, as that Stick, with the note for its owner", async () => {
    const { sent, gateway } = world({ text: "R112 a bag.", words: "mark" });
    const r = await handInAnswer(gateway, "sales", { question: "Q-1", answer: " R112 a bag. ", note: "Price list." });
    expect(r).toMatchObject({ status: 200, body: { handed_in: true } });
    expect(sent).toEqual([{ stick: "sales", cmd: "api.rooms.hand_in", payload: { question: "Q-1", text: "R112 a bag.", note: "Price list." } }]);
  });

  it("a refusal comes back in Pulsar's words, and nothing half is sent on", async () => {
    expect((await handInAnswer(world({ message: "Leave out links." }).gateway, "sales", { question: "Q-1", answer: "see www.x.co" })).body).toEqual({ error: "Leave out links." });
    expect((await handInAnswer(world(new Error("down")).gateway, "sales", { question: "Q-1", answer: "R1" })).status).toBe(400);
    const { sent, gateway } = world({});
    expect((await handInAnswer(gateway, "sales", { question: "Q-1" })).status).toBe(400);
    expect(sent).toEqual([]);
    expect((await handInAnswer(async () => undefined, "sales", { question: "Q-1", answer: "R1" })).status).toBe(503);
  });

  it("the tool reaches the engine, asks no approval of its own and is there for every Stick", () => {
    expect(stickToolRequest("hand_in_answer", { question: "Q-1", answer: "R1" }, { stickId: "sales", threadId: "t" }, new Set())).toMatchObject({ method: "POST", path: ROOM_ANSWER_PATH });
    expect(toolRequiresApproval("hand_in_answer", false)).toBe(false);
    expect(outsideRunToolRequiresApproval("follow_up" as never, "hand_in_answer")).toBe(false);
    expect(toolResultTaintsRun("hand_in_answer")).toBe(false);
    expect(hiddenStickTools(new Set())).not.toContain("hand_in_answer");
  });
});
