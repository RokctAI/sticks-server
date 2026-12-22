// Refund asks (Ray 2026-12-13: "Build refunds into hub ... a stick will ask for authorisation"). The hub records a refund
// a Stick asks for as Requested and never moves money; a person approves it on the hub (control:refund_approve), and a
// Stick is refused. Here the hub's Stick puts each Requested refund in front of the owner as an Approve/Decline card in
// its own chat, reusing the tender card (tender-ask-store.ts). Plain code, no model:
// - Raising: a timer lists the hub's Requested refunds (control:refund_list, as the hub Stick) and posts one card for each
//   refund not asked yet. Each refund is asked once (sticks_refund_asks).
// - Approve: control:refund_approve, sent for the owner who answered (their email as the requester, never a Stick's own
//   rights). Decline: control:refund_decline. The result is posted back as a line in the Stick's chat. When the payment
//   company refused it the hub marks the refund Failed, which is its end: the card closes and the line says why.
// - The hub's session user is the Stick, so the hook adds the owner's signed approval (refundApprovalProof: approver and
//   approval_proof), bound to this refund and verb. Only this hook makes one: it is never given to a Stick tool, so a
//   Stick's model cannot approve a refund (control#325 checks it).
// Nothing is approved without the owner's tap. Approval limits never cover refunds (approval-limits.ts).
// Why a sweep and not a hook on the Stick's refund_request call: a Stick's Pulsar calls go straight to Pulsar, so the
// engine never sees the result, and a new Stick tool needs a Rakazo patch (patches/0027 lists the tool names).
import { createHmac } from "node:crypto";
import type { SqlQuery } from "./plugin-draft-store.js";
import type { Lead, PostedAsk } from "./tender-asks.js";

/** The hub is looked at every few minutes; a refund is asked once. */
export const REFUND_ASK_EVERY_MS = 5 * 60_000;
export const REFUND_ACTIONS = [
  { id: "approve", label: "Approve" },
  { id: "decline", label: "Decline" },
] as const;
export const REFUND_TASK = "Refund ask (posted without a model turn)";

export const REFUND_ASKS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_refund_asks (
  bot_id text NOT NULL,
  refund text NOT NULL,
  run_id text NOT NULL,
  message_id text NOT NULL,
  answer text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (bot_id, refund)
)`;

/** One refund as control:refund_list returns it (the fields the card needs). */
export type HubRefund = {
  name: string;
  amount: string;
  reason: string;
  state: string;
  site_name?: string;
  source_name?: string;
  provider?: string;
  /** A plan's payment in words (its amount, day, plan and number), and the business that paid it. */
  payment?: string;
  business?: string;
};

export type RefundVerb = "approve" | "decline";

/**
 * The owner's approval the hub checks on control:refund_approve / refund_decline (control lib/refunds.py approval_proof):
 * "t=<unix>,v1=<hex>", hex = HMAC-SHA256(engine secret, "<t>\nrefund\n<verb>\n<refund>\n<approver, lower case>").
 * Good for 5 minutes on the hub. Called only from the card's answer hook, never from a Stick tool.
 */
export function refundApprovalProof(secret: string, verb: RefundVerb, refund: string, approver: string, ts: number): string {
  const t = Math.trunc(ts);
  const mac = createHmac("sha256", secret).update(`${t}\nrefund\n${verb}\n${refund}\n${approver.trim().toLowerCase()}`).digest("hex");
  return `t=${t},v1=${mac}`;
}

/** The card's one line and its detail. The hub's record has no payer's name, so the business that paid stands in, or its site. */
export function refundAskText(r: HubRefund): { text: string; detail: string } {
  const who = (r.business ?? "").trim() || (r.site_name ?? "").trim() || "the paying customer";
  const reason = (r.reason ?? "").trim() || "no reason given";
  const payment = (r.payment ?? "").trim();
  return {
    text: `Approve refund of R${r.amount} to ${who} (${reason})?`,
    detail: `${payment ? `The payment: ${payment}. Refund ${r.name}.` : `${r.provider || "Payment"} refund ${r.name} of the payment ${r.source_name || "(no reference)"}.`} Nothing is refunded until you approve.`,
  };
}

export type RefundAskDeps = {
  query: SqlQuery;
  /** The hub's Stick(s): the lead Stick of the hub's space. */
  leads: () => Promise<Lead[]>;
  /** The hub's Requested refunds, read as the hub Stick (no person is asking). Empty when the hub cannot be reached. */
  requested: (lead: Lead) => Promise<HubRefund[]>;
  /** Posts the Approve/Decline card in the Stick's chat. */
  postAsk: (lead: Lead, text: string, detail: string) => Promise<PostedAsk | undefined>;
  postNote: (lead: Lead, text: string) => Promise<void>;
  closeAsk: (a: { runId: string; messageId: string; answer: string }) => Promise<void>;
  /** The owner's sign-in email: the requester the hub records for an approval. */
  ownerEmail: (userId: string) => Promise<string | undefined>;
  /** One hub command for the person named as requester (requester headers), on the Stick's Pulsar account. */
  command: (botId: string, requestedBy: string, cmd: string, payload: Record<string, unknown>) => Promise<unknown>;
  /** The owner's signed approval for this refund and verb (refundApprovalProof with the engine secret, now). */
  approvalProof: (verb: RefundVerb, refund: string, approver: string) => string;
};

/** Posts a card for each Requested refund not asked before. Returns how many cards were posted. */
export async function raiseRefundAsks(deps: RefundAskDeps): Promise<number> {
  await deps.query(REFUND_ASKS_TABLE_SQL, []);
  let posted = 0;
  for (const lead of await deps.leads()) {
    const refunds = await deps.requested(lead).catch(() => [] as HubRefund[]);
    for (const r of refunds) {
      if (!r.name || r.state !== "Requested") continue;
      const seen = (await deps.query(`SELECT 1 FROM sticks_refund_asks WHERE bot_id = $1 AND refund = $2`, [lead.id, r.name])) as unknown[];
      if (seen.length) continue;
      const { text, detail } = refundAskText(r);
      const ask = await deps.postAsk(lead, text, detail);
      if (!ask) continue;
      await deps.query(`INSERT INTO sticks_refund_asks (bot_id, refund, run_id, message_id) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [
        lead.id,
        r.name,
        ask.runId,
        ask.messageId,
      ]);
      posted++;
    }
  }
  return posted;
}

export type RefundAnswer = { spaceId: string; runId: string; messageId: string; answeredByUserId: string; answer: string };

/** What the hub said: ok only when it says ok: true. */
export function hubOutcome(raw: unknown): { ok: boolean; state?: string; reason?: string; message?: string } {
  if (!raw || typeof raw !== "object") return { ok: false, reason: "no_answer", message: "" };
  const o = raw as { ok?: unknown; state?: unknown; reason?: unknown; message?: unknown };
  const message = typeof o.message === "string" ? o.message.trim() : "";
  if (o.ok === true) return { ok: true, state: typeof o.state === "string" ? o.state : undefined, message };
  return { ok: false, state: typeof o.state === "string" ? o.state : undefined, reason: typeof o.reason === "string" ? o.reason : "refused", message };
}

/**
 * The ask-answer hook: true when the answer was a refund card's (taken here), false for any other card. Only the owner
 * of the Stick may approve or decline; anyone else is refused in the chat and the card stays open. A refusal from the
 * hub is posted and the card is left open for another answer. A refund that is no longer Requested on the hub (Failed, or
 * decided there already) is over: it closes the card.
 */
export async function answerRefundAsk(deps: RefundAskDeps, input: RefundAnswer): Promise<boolean> {
  await deps.query(REFUND_ASKS_TABLE_SQL, []);
  const rows = (await deps.query(
    `SELECT a.bot_id, a.refund, a.answer, b."spaceId" AS space_id, b."userId" AS user_id
       FROM sticks_refund_asks a JOIN bots b ON b.id = a.bot_id WHERE a.run_id = $1 AND a.message_id = $2`,
    [input.runId, input.messageId],
  )) as Array<{ bot_id: string; refund: string; answer: string | null; space_id: string; user_id: string }>;
  const ask = rows[0];
  if (!ask) return false;
  const lead: Lead = { id: ask.bot_id, spaceId: ask.space_id, userId: ask.user_id };
  const answer = input.answer.trim().toLowerCase();
  if (ask.answer || ask.space_id !== input.spaceId) return true;
  if (answer !== "approve" && answer !== "decline") return true;
  if (input.answeredByUserId !== ask.user_id) {
    await deps.postNote(lead, "Only the owner of this Stick can approve or decline a refund. Nothing was sent.");
    return true;
  }
  const email = (await deps.ownerEmail(ask.user_id))?.trim();
  if (!email) {
    await deps.postNote(lead, "I cannot send this: your account has no email, so the hub cannot record who decided. Nothing was sent.");
    return true;
  }
  const claimed = (await deps.query(`UPDATE sticks_refund_asks SET answer = $3 WHERE run_id = $1 AND message_id = $2 AND answer IS NULL RETURNING 1`, [
    input.runId,
    input.messageId,
    answer,
  ])) as unknown[];
  if (!claimed.length) return true;
  const cmd = answer === "approve" ? "control:refund_approve" : "control:refund_decline";
  const payload = { refund: ask.refund, approver: email, approval_proof: deps.approvalProof(answer, ask.refund, email) };
  const out = hubOutcome(
    await deps.command(ask.bot_id, email, cmd, payload).catch((error: unknown) => ({
      ok: false,
      reason: "unreachable",
      message: error instanceof Error ? error.message : String(error),
    })),
  );
  if (!out.ok && out.state && out.state !== "Requested") {
    await deps.closeAsk({ runId: input.runId, messageId: input.messageId, answer });
    const what = out.state === "Failed" ? "did not go through, and no money went back" : "was settled before this";
    await deps.postNote(lead, `Refund ${ask.refund} ${what}. ${out.message}`.trim());
    return true;
  }
  if (!out.ok) {
    // The refund is still Requested on the hub, so the card opens again for the owner's next answer.
    await deps.query(`UPDATE sticks_refund_asks SET answer = NULL WHERE run_id = $1 AND message_id = $2`, [input.runId, input.messageId]);
    const verb = answer === "approve" ? "approve" : "decline";
    await deps.postNote(lead, `Pulsar did not ${verb} refund ${ask.refund} (${out.reason}). ${out.message}`.trim() + " It is still waiting for you.");
    return true;
  }
  await deps.closeAsk({ runId: input.runId, messageId: input.messageId, answer });
  await deps.postNote(
    lead,
    answer === "approve"
      ? `Refund ${ask.refund} approved${out.state ? `: ${out.state}` : ""}. ${out.message}`.trim()
      : `Refund ${ask.refund} declined. Nothing was sent.`,
  );
  return true;
}
