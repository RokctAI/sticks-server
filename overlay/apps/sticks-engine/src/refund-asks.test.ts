import { describe, expect, it } from "vitest";
import { answerRefundAsk, hubOutcome, raiseRefundAsks, refundApprovalProof, refundAskText, type HubRefund, type RefundAskDeps } from "./refund-asks.js";

const SECRET = "test-engine-secret";
const NOW = 1765600000;
const LEAD = { id: "hubstick", spaceId: "hub", userId: "owner" };
const OWNER_EMAIL = "owner@example.test";
const REFUND: HubRefund = {
  name: "RF-0001",
  amount: "250.00",
  reason: "Damaged on delivery",
  state: "Requested",
  site_name: "shop.example.test",
  source_name: "PAY-42",
  provider: "PayFast",
};

function fake(opts: { refunds?: HubRefund[]; hub?: (cmd: string, payload: Record<string, unknown>) => unknown; email?: string; ownerIsLead?: boolean } = {}) {
  const asks: Array<{ bot_id: string; refund: string; run_id: string; message_id: string; answer: string | null }> = [];
  const notes: string[] = [];
  const closed: string[] = [];
  const commands: Array<{ botId: string; requestedBy: string; cmd: string; payload: Record<string, unknown> }> = [];
  const posted: Array<{ text: string; detail: string }> = [];
  let n = 0;
  const query = async (text: string, v: unknown[] = []) => {
    if (text.startsWith("CREATE TABLE")) return [];
    if (text.startsWith("SELECT 1 FROM sticks_refund_asks")) return asks.filter((a) => a.bot_id === v[0] && a.refund === v[1]);
    if (text.startsWith("INSERT INTO sticks_refund_asks")) {
      asks.push({ bot_id: v[0] as string, refund: v[1] as string, run_id: v[2] as string, message_id: v[3] as string, answer: null });
      return [];
    }
    if (text.includes("FROM sticks_refund_asks a JOIN bots")) {
      return asks
        .filter((a) => a.run_id === v[0] && a.message_id === v[1])
        .map((a) => ({ bot_id: a.bot_id, refund: a.refund, answer: a.answer, space_id: LEAD.spaceId, user_id: LEAD.userId }));
    }
    if (text.startsWith("UPDATE sticks_refund_asks SET answer = $3")) {
      const a = asks.find((x) => x.run_id === v[0] && x.message_id === v[1] && x.answer === null);
      if (!a) return [];
      a.answer = v[2] as string;
      return [1];
    }
    if (text.startsWith("UPDATE sticks_refund_asks SET answer = NULL")) {
      const a = asks.find((x) => x.run_id === v[0] && x.message_id === v[1]);
      if (a) a.answer = null;
      return [];
    }
    throw new Error(`unexpected query: ${text}`);
  };
  const deps: RefundAskDeps = {
    query,
    leads: async () => [LEAD],
    requested: async () => opts.refunds ?? [REFUND],
    postAsk: async (_lead, text, detail) => {
      posted.push({ text, detail });
      n++;
      return { runId: `run${n}`, messageId: `msg${n}` };
    },
    postNote: async (_lead, text) => {
      notes.push(text);
    },
    closeAsk: async (a) => {
      closed.push(`${a.runId}:${a.answer}`);
    },
    ownerEmail: async () => ("email" in opts ? opts.email : OWNER_EMAIL),
    command: async (botId, requestedBy, cmd, payload) => {
      commands.push({ botId, requestedBy, cmd, payload });
      return opts.hub ? opts.hub(cmd, payload) : { ok: true, state: "Refunded", message: "Sent" };
    },
    approvalProof: (verb, refund, approver) => refundApprovalProof(SECRET, verb, refund, approver, NOW),
  };
  return { deps, asks, notes, closed, commands, posted };
}

const answer = (answerText: string, by = LEAD.userId) => ({ spaceId: LEAD.spaceId, runId: "run1", messageId: "msg1", answeredByUserId: by, answer: answerText });

describe("refund ask text", () => {
  it("reads as the owner's question, with the refund amount, payee and reason", () => {
    const { text, detail } = refundAskText(REFUND);
    expect(text).toBe("Approve refund of R250.00 to shop.example.test (Damaged on delivery)?");
    expect(detail).toContain("RF-0001");
    expect(detail).toContain("Nothing is refunded until you approve.");
  });

  it("falls back when the payee or reason is missing", () => {
    expect(refundAskText({ ...REFUND, site_name: "", reason: " " }).text).toBe("Approve refund of R250.00 to the paying customer (no reason given)?");
  });
});

describe("raising refund asks", () => {
  it("posts one card per Requested refund, and never twice", async () => {
    const f = fake();
    expect(await raiseRefundAsks(f.deps)).toBe(1);
    expect(await raiseRefundAsks(f.deps)).toBe(0);
    expect(f.posted).toHaveLength(1);
    expect(f.posted[0]!.text).toContain("R250.00");
  });

  it("leaves out refunds that are not Requested", async () => {
    const f = fake({ refunds: [{ ...REFUND, state: "Approved" }] });
    expect(await raiseRefundAsks(f.deps)).toBe(0);
  });
});

describe("answering a refund card", () => {
  it("Approve calls control:refund_approve for the owner, not the Stick, and closes the card", async () => {
    const f = fake();
    await raiseRefundAsks(f.deps);
    expect(await answerRefundAsk(f.deps, answer("Approve"))).toBe(true);
    expect(f.commands).toEqual([
      {
        botId: LEAD.id,
        requestedBy: OWNER_EMAIL,
        cmd: "control:refund_approve",
        payload: {
          refund: "RF-0001",
          approver: OWNER_EMAIL,
          approval_proof: refundApprovalProof(SECRET, "approve", "RF-0001", OWNER_EMAIL, NOW),
        },
      },
    ]);
    expect(f.commands[0]!.requestedBy).not.toBe(LEAD.id);
    expect(f.closed).toEqual(["run1:approve"]);
    expect(f.notes.at(-1)).toContain("RF-0001 approved");
  });

  it("Decline calls control:refund_decline and closes the card", async () => {
    const f = fake({ hub: () => ({ ok: true, state: "Declined", message: "" }) });
    await raiseRefundAsks(f.deps);
    await answerRefundAsk(f.deps, answer("decline"));
    expect(f.commands.map((c) => c.cmd)).toEqual(["control:refund_decline"]);
    expect(f.commands[0]!.requestedBy).toBe(OWNER_EMAIL);
    expect(f.commands[0]!.payload).toEqual({
      refund: "RF-0001",
      approver: OWNER_EMAIL,
      approval_proof: refundApprovalProof(SECRET, "decline", "RF-0001", OWNER_EMAIL, NOW),
    });
    expect(f.commands[0]!.payload.approval_proof).not.toBe(refundApprovalProof(SECRET, "approve", "RF-0001", OWNER_EMAIL, NOW));
    expect(f.closed).toEqual(["run1:decline"]);
  });

  it("refuses an answer from anyone who is not the owner, and sends nothing", async () => {
    const f = fake();
    await raiseRefundAsks(f.deps);
    expect(await answerRefundAsk(f.deps, answer("approve", "someone-else"))).toBe(true);
    expect(f.commands).toEqual([]);
    expect(f.closed).toEqual([]);
    expect(f.asks[0]!.answer).toBeNull();
    expect(f.notes.at(-1)).toContain("Only the owner");
  });

  it("refuses to send when the owner has no email", async () => {
    const f = fake({ email: undefined });
    await raiseRefundAsks(f.deps);
    await answerRefundAsk(f.deps, answer("approve"));
    expect(f.commands).toEqual([]);
    expect(f.notes.at(-1)).toContain("no email");
  });

  it("reports a refusal from the hub and leaves the card open for another answer", async () => {
    const f = fake({ hub: () => ({ ok: false, state: null, reason: "stick_cannot_approve", message: "A Stick cannot approve or decline a refund." }) });
    await raiseRefundAsks(f.deps);
    await answerRefundAsk(f.deps, answer("approve"));
    expect(f.notes.at(-1)).toContain("stick_cannot_approve");
    expect(f.notes.at(-1)).toContain("still waiting");
    expect(f.closed).toEqual([]);
    expect(f.asks[0]!.answer).toBeNull();
  });

  it("reports an unreachable hub the same way", async () => {
    const f = fake({
      hub: () => {
        throw new Error("connection refused");
      },
    });
    await raiseRefundAsks(f.deps);
    await answerRefundAsk(f.deps, answer("approve"));
    expect(f.notes.at(-1)).toContain("connection refused");
    expect(f.asks[0]!.answer).toBeNull();
  });

  it("ignores an unknown answer and hands other cards on", async () => {
    const f = fake();
    await raiseRefundAsks(f.deps);
    expect(await answerRefundAsk(f.deps, answer("maybe"))).toBe(true);
    expect(f.commands).toEqual([]);
    expect(await answerRefundAsk(f.deps, { ...answer("approve"), runId: "other", messageId: "other" })).toBe(false);
  });
});

describe("refundApprovalProof", () => {
  it("matches the fixed vector the hub asserts (control fleet/pulsar/cmds_tests/test_refunds.py)", () => {
    expect(refundApprovalProof(SECRET, "approve", "PR-0001", "Ray@Rokct.example", NOW)).toBe(
      "t=1765600000,v1=93ec69cf349695d883a6192f8ba744db2202360f3877cee59e8a44bc33633266",
    );
  });

  it("is never handed to a Stick tool: only the answer hook in engine.ts makes one", async () => {
    const { readFile } = await import("node:fs/promises");
    const dir = new URL(".", import.meta.url);
    const { readdir } = await import("node:fs/promises");
    const users: string[] = [];
    for (const f of await readdir(dir)) {
      if (!f.endsWith(".ts") || f.endsWith(".test.ts") || f === "refund-asks.ts") continue;
      if ((await readFile(new URL(f, dir), "utf8")).includes("refundApprovalProof")) users.push(f);
    }
    expect(users).toEqual(["engine.ts"]);
    const engine = await readFile(new URL("engine.ts", dir), "utf8");
    expect(engine.match(/refundApprovalProof\(/g)).toHaveLength(1);
    expect(engine).toMatch(/approvalProof: \(verb, refund, approver\) => refundApprovalProof\(secret/);
  });
});

describe("hubOutcome", () => {
  it("counts only ok: true as success", () => {
    expect(hubOutcome({ ok: true, state: "Refunded" }).ok).toBe(true);
    expect(hubOutcome({ status: "error", message: "nope" }).ok).toBe(false);
    expect(hubOutcome(undefined).ok).toBe(false);
  });
});
