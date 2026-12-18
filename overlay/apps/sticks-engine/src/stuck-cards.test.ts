import { describe, expect, it } from "vitest";
import { MessageBlock } from "../../../packages/contracts/src/threads/message-blocks.ts";
import { fixItReply, unverifiedReply } from "./harness.js";
import { answerPrompt, answerStuckCard, raiseStuckCard, STUCK_CARD_TELL, stepWords, stuckCard, stuckOptions, type StuckCardDeps, type StuckChat } from "./stuck-cards.js";

const refused = {
  op: "create",
  doctype: "Sales Invoice",
  tries: 3,
  why: "refused" as const,
  validation: { type: "validation" as const, field: "customer", fix: "customer must be an existing Customer.", closest: ["Acme Ltd", "Acme Trading"], allowed: ["Acme Ltd", "Bolt Co", "Cedar", "Dune"] },
};

/** A small in-memory sticks_stuck_cards and a record of what the card side did. */
function fakeDeps(chat: StuckChat | null = { threadId: "t1", botId: "s1", spaceId: "sp1", userId: "u1" }) {
  const rows: Record<string, unknown>[] = [];
  const posted: unknown[] = [];
  const closed: { runId: string; messageId: string; answer: string }[] = [];
  const started: { chat: StuckChat; prompt: string }[] = [];
  const cleared: string[] = [];
  let n = 0;
  const deps: StuckCardDeps = {
    query: async (text, params = []) => {
      const p = params as string[];
      if (text.startsWith("CREATE TABLE")) return [];
      if (text.startsWith("SELECT 1 FROM sticks_stuck_cards")) return rows.filter((r) => r.bot_id === p[0] && r.thread_id === p[1] && r.tool === p[2] && r.answer == null);
      if (text.startsWith("INSERT INTO sticks_stuck_cards")) {
        rows.push({ run_id: p[0], message_id: p[1], bot_id: p[2], thread_id: p[3], space_id: p[4], user_id: p[5], tool: p[6], step: p[7], field: p[8], options: JSON.parse(p[9] ?? "[]"), answer: null });
        return [];
      }
      if (text.startsWith("SELECT bot_id")) return rows.filter((r) => r.run_id === p[0] && r.message_id === p[1]);
      if (text.startsWith("UPDATE sticks_stuck_cards")) {
        const r = rows.find((x) => x.run_id === p[0] && x.message_id === p[1] && x.answer == null);
        if (!r) return [];
        r.answer = p[2];
        return [1];
      }
      throw new Error(`unexpected query ${text}`);
    },
    chat: async () => chat ?? undefined,
    postAsk: async (_c, block) => {
      posted.push(block);
      n += 1;
      return { runId: `r${n}`, messageId: `m${n}` };
    },
    closeAsk: async (a) => void closed.push(a),
    startStick: async (c, prompt) => void started.push({ chat: c, prompt }),
    clearTries: (stick, thread, tool) => void cleared.push(`${stick}/${thread}/${tool}`),
  };
  return { deps, rows, posted, closed, started, cleared };
}

describe("I'm stuck card", () => {
  it("says the step in plain words", () => {
    expect(stepWords({ op: "create", doctype: "Sales Invoice" })).toBe("save a new Sales Invoice");
    expect(stepWords({ op: "update", doctype: "Customer", name: "CUST-0001" })).toBe("change Customer CUST-0001");
    expect(stepWords({ op: "submit", doctype: "Quotation" })).toBe("submit the Quotation");
    expect(stepWords({ op: "find", doctype: "" })).toBe("look up records");
  });

  it("offers Pulsar's closest values first, then allowed ones, three at most, text only", () => {
    expect(stuckOptions(refused.validation)).toEqual(["Acme Ltd", "Acme Trading", "Bolt Co"]);
    expect(stuckOptions({ type: "validation", allowed: [{ a: 1 }, "", "x".repeat(81), 7] })).toEqual(["7"]);
    expect(stuckOptions(undefined)).toEqual([]);
  });

  it("a refused step: what was tried, where it stopped, what is needed, a button per value and Leave it", () => {
    const card = stuckCard(refused);
    expect(card.text).toBe("I'm stuck: I couldn't save a new Sales Invoice");
    expect(card.stuck.tried).toBe("I tried to save a new Sales Invoice 3 times.");
    expect(card.stuck.stopped).toBe("Pulsar refused it each time: customer must be an existing Customer.");
    expect(card.stuck.needs).toBe("Which customer should I use? Pick one, or tell me another.");
    expect(card.actions.map((a) => a.id)).toEqual(["use_0", "use_1", "use_2", "leave"]);
    expect(card.actions[0]?.label).toBe("Use Acme Ltd");
    expect(card.detail.split("\n")).toEqual([card.stuck.tried, card.stuck.stopped, card.stuck.needs]);
  });

  it("with nothing to pick, it asks for the field, or for what to change", () => {
    expect(stuckCard({ ...refused, validation: { type: "validation", field: "due_date", message: "must be a date" } }).stuck.needs).toBe("Please tell me the right due_date to use, or leave it.");
    const bare = stuckCard({ op: "update", doctype: "Item", tries: 2, why: "refused" });
    expect(bare.stuck.needs).toBe("Please tell me what to change, or leave it.");
    expect(bare.stuck.tried).toBe("I tried to change the Item twice.");
    expect(bare.actions).toEqual([{ id: "leave", label: "Leave it" }]);
  });

  it("a write saved differently names what it sent and what Pulsar kept", () => {
    const card = stuckCard({ op: "update", doctype: "Task", name: "T-9", tries: 3, why: "saved_differently", mismatches: [{ field: "exp_end_date", sent: "2026-12-20", saved: "2026-12-02" }] });
    expect(card.stuck.stopped).toBe('It saved, but Pulsar kept different values: exp_end_date (I sent 2026-12-20, it kept 2026-12-02).');
    expect(card.stuck.needs).toBe("Please check the record and tell me the right exp_end_date, or leave it.");
    expect(card.stuck.options).toEqual([]);
  });

  it("the engine's message block schema keeps the card, stuck part included (patch 0076)", () => {
    const parsed = MessageBlock.parse(stuckCard(refused)) as { stuck?: unknown };
    expect(parsed.stuck).toEqual(stuckCard(refused).stuck);
  });

  it("posts one card per Stick, chat and step while it is open", async () => {
    const f = fakeDeps();
    expect(await raiseStuckCard(f.deps, "s1", "t1", "selling/create", refused)).toBe(true);
    expect(await raiseStuckCard(f.deps, "s1", "t1", "selling/create", refused)).toBe(true);
    expect(f.posted).toHaveLength(1);
    expect(await raiseStuckCard(f.deps, "s1", "t1", "selling/update", refused)).toBe(true);
    expect(f.posted).toHaveLength(2);
  });

  it("posts nothing without a chat, or in a chat that is not the Stick's", async () => {
    expect(await raiseStuckCard(fakeDeps().deps, "s1", "", "selling/create", refused)).toBe(false);
    const f = fakeDeps(null);
    expect(await raiseStuckCard(f.deps, "s1", "t1", "selling/create", refused)).toBe(false);
    expect(f.posted).toHaveLength(0);
  });

  it("a picked value starts the Stick again with it, once, and the step's tries start over", async () => {
    const f = fakeDeps();
    await raiseStuckCard(f.deps, "s1", "t1", "selling/create", refused);
    const input = { spaceId: "sp1", runId: "r1", messageId: "m1", answeredByUserId: "u1", answer: "use_1" };
    expect(await answerStuckCard(f.deps, input)).toBe(true);
    expect(f.closed).toEqual([{ runId: "r1", messageId: "m1", answer: "Use Acme Trading" }]);
    expect(f.cleared).toEqual(["s1/t1/selling/create"]);
    expect(f.started).toHaveLength(1);
    expect(f.started[0]?.prompt).toBe(answerPrompt("save a new Sales Invoice", "customer", "Acme Trading", undefined));
    expect(f.started[0]?.prompt).toContain('picked "Acme Trading" for customer');
    expect(await answerStuckCard(f.deps, input)).toBe(true);
    expect(f.started).toHaveLength(1);
    // Answered: the next give-up on the same step may post a new card.
    await raiseStuckCard(f.deps, "s1", "t1", "selling/create", refused);
    expect(f.posted).toHaveLength(2);
  });

  it("a typed answer goes to the Stick as the person wrote it", async () => {
    const f = fakeDeps();
    await raiseStuckCard(f.deps, "s1", "t1", "selling/create", refused);
    await answerStuckCard(f.deps, { spaceId: "sp1", runId: "r1", messageId: "m1", answeredByUserId: "u1", answer: "Use the customer Acme Holdings" });
    expect(f.started[0]?.prompt).toContain('The person answered your card: "Use the customer Acme Holdings"');
  });

  it("Leave it closes the card and starts nothing", async () => {
    const f = fakeDeps();
    await raiseStuckCard(f.deps, "s1", "t1", "selling/create", refused);
    await answerStuckCard(f.deps, { spaceId: "sp1", runId: "r1", messageId: "m1", answeredByUserId: "u1", answer: "leave" });
    expect(f.closed[0]?.answer).toBe("Left it");
    expect(f.started).toHaveLength(0);
    expect(f.cleared).toHaveLength(0);
  });

  it("only the chat's own person may answer; other cards are left to their hooks", async () => {
    const f = fakeDeps();
    await raiseStuckCard(f.deps, "s1", "t1", "selling/create", refused);
    expect(await answerStuckCard(f.deps, { spaceId: "sp1", runId: "r1", messageId: "m1", answeredByUserId: "someone-else", answer: "use_0" })).toBe(true);
    expect(await answerStuckCard(f.deps, { spaceId: "sp9", runId: "r1", messageId: "m1", answeredByUserId: "u1", answer: "use_0" })).toBe(true);
    expect(await answerStuckCard(f.deps, { spaceId: "sp1", runId: "r1", messageId: "m1", answeredByUserId: "u1", answer: "use_7" })).toBe(true);
    expect(f.started).toHaveLength(0);
    expect(await answerStuckCard(f.deps, { spaceId: "sp1", runId: "r9", messageId: "m9", answeredByUserId: "u1", answer: "accept" })).toBe(false);
  });

  it("once the card is up, the Stick is told not to repeat it", () => {
    const v = { type: "validation" as const, field: "customer", fix: "customer is required" };
    expect(String(fixItReply(v, 3, 2, true).body.error)).toContain(STUCK_CARD_TELL);
    expect(String(fixItReply(v, 3, 2).body.error)).toContain("Tell the person you are stuck");
    const v2 = { ok: false, mismatches: [{ field: "qty", sent: 2, saved: 1 }] };
    expect(String(unverifiedReply({}, v2).body.error)).toContain("Check the record and fix it");
    expect(String(unverifiedReply({}, v2, { tries: 3, cardUp: true }).body.error)).toContain(STUCK_CARD_TELL);
    expect(String(unverifiedReply({}, v2, { tries: 3, cardUp: false }).body.error)).toContain("Stop trying");
  });
});
