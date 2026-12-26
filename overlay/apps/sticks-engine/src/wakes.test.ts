import { describe, expect, it } from "vitest";
import { outsideRunToolRequiresApproval, toolRequiresApproval, toolResultTaintsRun } from "../../../packages/core/src/runs/action-approval.ts";
import type { DutyState } from "./duty.js";
import { hiddenStickTools, pluginOn, stickToolRequest } from "./stick-tools.js";
import {
  answerLetter, type CardDeps, DRAFTS_PATH, DRAFTS_PLUGIN, handInDraft, readAnswer, readWake, sticksForJob, type WakeDeps, wakePrompt, type WakeStick, wakeStick,
} from "./wakes.js";

const stick = (id: string, description: string | null, more: Partial<WakeStick> = {}): WakeStick => ({
  id, spaceId: "s1", userId: "owner", spawnKey: null, description, parentBotId: null, assigned: false, ...more,
});
const CHIEF = stick("chief", "Chief of Staff\nRuns the team");
const BOOKS = stick("books", "Bookkeeper\nKeeps the books (She/her)");
const DIARY = stick("diary", "Receptionist\nKeeps the diary");
const WAKE = { site: "acme.usesticks.com", wake: "WAKE-1", try: 1, job: "books", title: "An invoice is still unpaid", task: "Write the next letter.\n\nWhat we know:\n- Owed: R500.00" };

describe("which Stick writes the letter (queue item 492)", () => {
  const ids = (job: string, team: WakeStick[]) => {
    const { suited, cover } = sticksForJob(job, team);
    return { suited: suited.map((s) => s.id), cover: cover.map((s) => s.id) };
  };

  it("the one whose job it is, with the chief of staff standing in", () => {
    expect(ids("books", [CHIEF, BOOKS, DIARY])).toEqual({ suited: ["books"], cover: ["chief"] });
    expect(ids("diary", [CHIEF, BOOKS, DIARY])).toEqual({ suited: ["diary"], cover: ["chief"] });
    expect(ids("sales", [CHIEF, BOOKS, DIARY])).toEqual({ suited: [], cover: ["chief"] });
  });

  it("the owner's PA keeps the diary; no other Stick of the platform's own is asked, nor one that works for a person", () => {
    const pa = stick("pa", "Personal assistant", { spawnKey: "sticks-owner-pa:owner" });
    const own = [stick("onboarding", "Bookkeeper", { spawnKey: "sticks-onboarding" }), stick("host", "Bookkeeper", { spawnKey: "lesson-host:1" })];
    expect(ids("diary", [pa, ...own])).toEqual({ suited: ["pa"], cover: ["pa"] });
    expect(ids("books", [...own, stick("theirs", "Bookkeeper", { assigned: true })])).toEqual({ suited: [], cover: [] });
  });

  it("with no chief of staff the business's first Stick stands in", () => {
    expect(ids("books", [DIARY, stick("later", "Driver")])).toEqual({ suited: [], cover: ["diary"] });
  });
});

describe("a wake from Pulsar", () => {
  it("is read only when it is whole", () => {
    expect(readWake(WAKE)).toEqual({ wake: "WAKE-1", try: 1, job: "books", title: WAKE.title, task: WAKE.task });
    for (const wrong of [{ wake: "" }, { wake: 'x"y' }, { try: 0 }, { try: "1" }, { job: "toString" }, { job: "boss" }, { title: " " }, { task: "" }, { task: "x".repeat(6_001) }]) {
      expect(readWake({ ...WAKE, ...wrong }), JSON.stringify(wrong).slice(0, 40)).toBeUndefined();
    }
  });

  it("tells the Stick to hand the letter in, and nothing else", () => {
    const prompt = wakePrompt(readWake(WAKE)!);
    expect(prompt).toContain(WAKE.task);
    expect(prompt).toContain('hand_in_draft once with wake "WAKE-1"');
    expect(prompt).toContain("don't send it any other way");
  });

  const working: DutyState = { on_duty: true, state: "working", reason: null, until: null };
  const resting: DutyState = { on_duty: false, state: "resting", reason: "outside working hours", until: null };
  const off: DutyState = { on_duty: false, state: "off_duty", reason: null, until: null };

  function world(team: WakeStick[], more: Partial<WakeDeps> & { state?: Record<string, DutyState> } = {}) {
    const wakes: Array<{ org: string; wake: string; try: number; bot_id: string }> = [];
    const started: Array<{ id: string; prompt: string }> = [];
    const deps: WakeDeps = {
      query: async (text: string, v: unknown[] = []) => {
        if (text.startsWith("CREATE TABLE") || text.includes("interval '120 days'")) return [];
        if (text.includes("FROM sticks_assignments")) return team.filter((s) => s.assigned).map((s) => ({ bot_id: s.id }));
        if (text.includes("FROM bots b JOIN spaces")) return team.map(({ assigned: _a, parent, ...s }) => ({ ...s, parentKey: parent?.spawnKey ?? null, parentDescription: parent?.description ?? null }));
        const same = (w: (typeof wakes)[number]) => w.org === v[0] && w.wake === v[1] && w.try === v[2];
        if (text.startsWith("SELECT bot_id FROM sticks_wakes")) return wakes.filter(same);
        if (text.startsWith("INSERT INTO sticks_wakes")) {
          if (wakes.some(same)) return [];
          wakes.push({ org: v[0] as string, wake: v[1] as string, try: v[2] as number, bot_id: v[3] as string });
          return [{ bot_id: v[3] }];
        }
        if (text.startsWith("DELETE FROM sticks_wakes WHERE org_id")) return wakes.splice(wakes.findIndex(same), 1);
        throw new Error(`unexpected query: ${text}`);
      },
      isOwner: async (_org, userId) => userId === "owner",
      held: () => false,
      duty: async (id) => more.state?.[id] ?? working,
      hasAccount: async () => true,
      startStick: async (s, prompt) => {
        started.push({ id: s.id, prompt });
      },
      ...more,
    };
    return { deps, started, wakes };
  }
  const wake = (deps: WakeDeps, more: Record<string, unknown> = {}, org = "acme") => wakeStick(deps, org, readWake({ ...WAKE, ...more })!);

  it("starts one run, however often it is told; another try or another business is a wake of its own", async () => {
    const { deps, started } = world([CHIEF, BOOKS]);
    expect(await wake(deps)).toEqual({ status: "woken", stick: "books" });
    expect(await wake(deps)).toEqual({ status: "woken", stick: "books" });
    expect(started.map((s) => s.id)).toEqual(["books"]);
    await wake(deps, { try: 2 });
    await wake(deps, {}, "globex");
    expect(started).toHaveLength(3);
  });

  it("two calls at once start one run", async () => {
    const { deps, started } = world([BOOKS]);
    expect(await Promise.all([wake(deps), wake(deps)])).toEqual([{ status: "woken", stick: "books" }, { status: "woken", stick: "books" }]);
    expect(started).toHaveLength(1);
  });

  it("waits for a Stick outside its hours, and covers for one sent off duty", async () => {
    expect(await wake(world([CHIEF, BOOKS], { state: { books: resting } }).deps)).toEqual({ status: "later" });
    expect(await wake(world([CHIEF, BOOKS], { state: { books: off } }).deps)).toEqual({ status: "woken", stick: "chief" });
    expect(await wake(world([CHIEF, BOOKS], { state: { books: off, chief: off } }).deps)).toEqual({ status: "later" });
  });

  it("starts nothing during an update, or for a Stick that has no account or may not see these records", async () => {
    const held = world([CHIEF, BOOKS], { held: () => true });
    expect(await wake(held.deps)).toEqual({ status: "later" });
    expect(held.started).toEqual([]);
    expect(await wake(world([CHIEF, BOOKS], { hasAccount: async (id) => id !== "books" }).deps)).toEqual({ status: "woken", stick: "chief" });
    const seen: string[] = [];
    const closed = world([CHIEF, BOOKS], { maySee: async (id, doctype) => { seen.push(`${id} ${doctype}`); return false; } });
    expect(await wake(closed.deps)).toEqual({ status: "later" });
    expect(seen).toEqual(["books Sales Invoice", "chief Sales Invoice"]);
  });

  it("only Sticks of an owner: nobody else could say yes", async () => {
    expect(await wake(world([{ ...BOOKS, userId: "staff" }]).deps)).toEqual({ status: "nobody" });
    expect(await wake(world([{ ...BOOKS, userId: "staff" }, CHIEF]).deps)).toEqual({ status: "woken", stick: "chief" });
  });

  it("a business that signed up has its Sticks under the sign-up's stand-in, and they are asked too", async () => {
    expect(await wake(world([{ ...CHIEF, userId: "onboarding-1" }]).deps)).toEqual({ status: "woken", stick: "chief" });
  });

  it("a start that fails is not remembered as done", async () => {
    let broken = true;
    const { deps, wakes } = world([BOOKS], { startStick: async () => { if (broken) throw new Error("no queue"); } });
    await expect(wake(deps)).rejects.toThrow("no queue");
    expect(wakes).toEqual([]);
    broken = false;
    expect(await wake(deps)).toEqual({ status: "woken", stick: "books" });
  });
});

describe("the letter, and the owner's answer", () => {
  const LETTER = { wake: "WAKE-1", question: "R500.00 is still unpaid. Send this letter?", to: "thandi@example.com", subject: "Your invoice", message: "Hi Thandi\n\nAcme", words: "mark-1" };

  function world(answers: Record<string, unknown> = {}) {
    const sent: Array<{ stick: string; who: string | undefined; cmd: string; payload: Record<string, unknown> }> = [];
    const cards: Array<{ run_id: string; message_id: string; bot_id: string; wake: string; words: string; answer: string | null }> = [];
    const asks: Array<{ question: string; to: string; subject: string; body: string }> = [];
    const notes: string[] = [];
    const closed: string[] = [];
    const replies: Record<string, unknown> = { "api.wakes.hand_in": LETTER, "api.wakes.leave": { left: true }, "api.wakes.answer": { sent: true, why: null }, ...answers };
    const deps: CardDeps = {
      query: async (text: string, v: unknown[] = []) => {
        if (text.startsWith("CREATE TABLE") || text.includes("interval '120 days'")) return [];
        if (text.startsWith(`SELECT id, "spaceId"`)) return v[0] === "books" ? [{ id: "books", spaceId: "s1", userId: "owner" }] : [];
        const here = (c: (typeof cards)[number]) => c.run_id === v[0] && c.message_id === v[1];
        if (text.startsWith("INSERT INTO sticks_wake_cards")) {
          cards.push({ run_id: v[0] as string, message_id: v[1] as string, bot_id: v[2] as string, wake: v[3] as string, words: v[4] as string, answer: null });
          return [];
        }
        if (text.includes("SET answer = 'replaced'")) {
          const old = cards.filter((c) => c.bot_id === v[0] && c.wake === v[1] && c.answer === null);
          for (const c of old) c.answer = "replaced";
          return old;
        }
        if (text.startsWith("SELECT c.bot_id")) return cards.filter(here).map((c) => ({ ...c, space_id: "s1", user_id: "owner" }));
        if (text.includes("SET answer = $3")) {
          const c = cards.find((x) => here(x) && x.answer === null);
          if (c) c.answer = v[2] as string;
          return c ? [1] : [];
        }
        if (text.includes("SET answer = NULL")) {
          for (const c of cards.filter(here)) c.answer = null;
          return [];
        }
        throw new Error(`unexpected query: ${text}`);
      },
      gateway: async (id, who) => async (cmd, payload) => {
        sent.push({ stick: id, who, cmd, payload });
        const r = replies[cmd];
        if (r instanceof Error) throw r;
        return r;
      },
      postAsk: async (_s, question, letter) => {
        asks.push({ question, ...letter });
        return { runId: `run${asks.length}`, messageId: `msg${asks.length}` };
      },
      postNote: async (_s, text) => {
        notes.push(text);
      },
      closeAsk: async (a) => {
        closed.push(`${a.runId}:${a.answer}${a.email ? `:${a.email.body}` : ""}`);
      },
      personName: async (_s, userId) => (userId === "stranger" ? undefined : `${userId}@acme.co`),
    };
    return { deps, sent, cards, asks, notes, closed, replies };
  }
  const words = { wake: "WAKE-1", subject: "Your invoice", message: "Hi Thandi" };
  const press = (answer: string, by = "owner", n = 1) => ({ spaceId: "s1", runId: `run${n}`, messageId: `msg${n}`, answeredByUserId: by, answer });

  it("is handed in with a tool every run has, that asks nothing itself, with the Stick taken from the run", () => {
    expect(pluginOn(DRAFTS_PLUGIN, new Set())).toBe(true);
    expect(hiddenStickTools(new Set())).not.toContain("hand_in_draft");
    expect(toolRequiresApproval("hand_in_draft", false)).toBe(false);
    expect(outsideRunToolRequiresApproval("follow_up" as never, "hand_in_draft")).toBe(false);
    expect(toolResultTaintsRun("hand_in_draft")).toBe(false);
    const r = stickToolRequest("hand_in_draft", { ...words, stick_id: "other" }, { stickId: "books", threadId: "t1" }, new Set());
    expect(r).toEqual({ plugin: DRAFTS_PLUGIN, method: "POST", path: DRAFTS_PATH, body: { ...words, stick_id: "books", thread_id: "t1" } });
  });

  it("goes to Pulsar as that Stick, and comes back whole on one card", async () => {
    const w = world();
    const r = await handInDraft(w.deps, "books", { ...words, message: "Hi Thandi, damn" });
    expect(r).toMatchObject({ status: 200, body: { handed_in: true } });
    expect(w.sent).toEqual([{ stick: "books", who: undefined, cmd: "api.wakes.hand_in", payload: { ...words, message: "Hi Thandi," } }]);
    expect(w.asks).toEqual([{ question: LETTER.question, to: LETTER.to, subject: LETTER.subject, body: "Hi Thandi\n\nAcme" }]);
    // The letter's words are only in the chat.
    expect(JSON.stringify(w.cards)).not.toContain("Thandi");
    await handInDraft(w.deps, "books", words);
    expect(w.closed).toEqual(["run1:replaced"]);
    expect(w.cards.map((c) => c.answer)).toEqual(["replaced", null]);
  });

  it("shows no card when Pulsar takes no letter, and passes on why", async () => {
    const w = world({ "api.wakes.hand_in": { status: "error", message: "No letter is needed any more: It is paid." } });
    expect(await handInDraft(w.deps, "books", words)).toEqual({ status: 400, body: { error: "No letter is needed any more: It is paid." } });
    w.replies["api.wakes.hand_in"] = new Error("ECONNREFUSED 10.0.0.1");
    expect((await handInDraft(w.deps, "books", words)).body.error).toMatch(/did not answer/);
    for (const wrong of [{}, { wake: "WAKE-1" }, { ...words, message: " " }, { ...words, no_letter: "Why" }]) expect((await handInDraft(w.deps, "books", wrong)).status).toBe(400);
    expect(w.asks).toEqual([]);
  });

  it("a Stick may say that no letter should go", async () => {
    const w = world();
    expect(await handInDraft(w.deps, "books", { wake: "WAKE-1", no_letter: "They paid yesterday." })).toMatchObject({ status: 200, body: { handed_in: false } });
    expect(w.sent.map((s) => [s.cmd, s.payload])).toEqual([["api.wakes.leave", { wake: "WAKE-1", why: "They paid yesterday." }]]);
    expect(w.asks).toEqual([]);
  });

  it("the yes goes to Pulsar once, in the name of the person who pressed, with the mark of the words", async () => {
    const w = world();
    await handInDraft(w.deps, "books", words);
    expect(await answerLetter(w.deps, press("allow"))).toBe(true);
    expect(await answerLetter(w.deps, press("allow"))).toBe(true);
    expect(w.sent.slice(1)).toEqual([{ stick: "books", who: "owner@acme.co", cmd: "api.wakes.answer", payload: { wake: "WAKE-1", yes: 1, words: "mark-1" } }]);
    expect(w.closed).toEqual(["run1:allow"]);
    expect(w.notes).toEqual(["Thank you. It goes to the customer by email, in the business's name."]);
  });

  it("a no sends nothing; a yes that came too late says why", async () => {
    const no = world({ "api.wakes.answer": { sent: false, why: "The owner said no." } });
    await handInDraft(no.deps, "books", words);
    await answerLetter(no.deps, press("deny"));
    expect(no.sent[1]!.payload.yes).toBe(0);
    expect(no.notes).toEqual(["Okay, nothing was sent."]);
    const late = world({ "api.wakes.answer": { sent: false, why: "It is paid." } });
    await handInDraft(late.deps, "books", words);
    // The apps show "Email sent" for a yes that went through, so this one doesn't.
    await expect(answerLetter(late.deps, press("allow"))).rejects.toThrow("It is paid.");
    expect(late.notes).toEqual(["Nothing was sent. It is paid."]);
    expect(late.closed).toEqual(["run1:allow"]);
  });

  it("stays open when Pulsar refuses the person or does not answer", async () => {
    const w = world({ "api.wakes.answer": { status: "error", message: "Only the owner can say yes to a letter to a customer. Nothing was sent." } });
    await handInDraft(w.deps, "books", words);
    await expect(answerLetter(w.deps, press("allow", "staff"))).rejects.toThrow("Only the owner");
    await expect(answerLetter(w.deps, press("allow", "stranger"))).rejects.toThrow("Only the owner");
    w.replies["api.wakes.answer"] = new Error("down");
    await expect(answerLetter(w.deps, press("allow"))).rejects.toThrow("did not answer");
    expect(w.sent.slice(1).map((s) => s.who)).toEqual(["staff@acme.co", "owner@acme.co"]);
    expect(w.closed).toEqual([]);
    expect(w.notes[0]).toBe("Only the owner can say yes to a letter to a customer. Nothing was sent. The question is still open.");
    w.replies["api.wakes.answer"] = { sent: true, why: null };
    await answerLetter(w.deps, press("allow"));
    expect(w.closed).toEqual(["run1:allow"]);
  });

  const draft = (body: string, more = {}) => JSON.stringify({ outgoingDraft: { kind: "email", to: LETTER.to, subject: LETTER.subject, body, ...more } });
  it("reads what the Email card of the apps and the website sends back", async () => {
    expect(readAnswer(draft("Own words"))).toEqual({ yes: true, letter: { to: LETTER.to, subject: LETTER.subject, body: "Own words" } });
    for (const other of ["", "send", "{", "{}", draft("x", { kind: "message" }), draft("x", { to: 1 })]) expect(readAnswer(other), other).toBeUndefined();
    const w = world();
    await handInDraft(w.deps, "books", words);
    await answerLetter(w.deps, press(draft("Own words")));
    expect(w.sent[1]!.payload).toEqual({ wake: "WAKE-1", yes: 1, words: "mark-1", to: LETTER.to, subject: LETTER.subject, message: "Own words" });
    expect(w.closed).toEqual(["run1:allow:Own words"]);
  });

  it("leaves every other card, space and answer alone", async () => {
    const w = world();
    await handInDraft(w.deps, "books", words);
    expect(await answerLetter(w.deps, press("approve", "owner", 7))).toBe(false);
    expect(await answerLetter(w.deps, { ...press("allow"), spaceId: "s2" })).toBe(true);
    expect(await answerLetter(w.deps, press("later"))).toBe(true);
    expect(w.sent).toHaveLength(1);
  });
});
