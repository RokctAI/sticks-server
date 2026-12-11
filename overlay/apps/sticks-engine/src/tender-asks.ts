// Tender and grant asks with no model (Ray 2026-12-11: "card show me tender i accept or decline"; a Stick works on a
// tender only after the owner accepts). A timer finds each lead Stick's matches (Pulsar tenders plugin, plain code)
// and posts one Accept/Decline card per match in the lead Stick's chat. Nothing here calls a model:
// - Decline: Pulsar records it (the match is never raised again) and the card closes. No turn, no credits.
// - Accept: Pulsar records it and makes the project; only then is the Stick started, with the project brief.
// The card's answer is taken by the ask-answer hook (patch 0052) before the run machinery sees it.
// The card is posted as the Stick (its chat, name and avatar) and its finds count in its morning brief, so the owner
// sees the Stick doing the work. Sources are never shown: the card names what it is, who issued it, the closing date and missing documents.
import type { SqlQuery } from "./plugin-draft-store.js";

export const TENDER_ASK_KINDS = ["tender", "grant"] as const;
export type TenderAskKind = (typeof TENDER_ASK_KINDS)[number];
/** The timer looks every hour; the daily round runs at the first look from this local hour. */
export const TENDER_ASK_EVERY_MS = 60 * 60 * 1000;
export const TENDER_ROUND_HOUR = 8;
/** The daily round's cards: the best few only (Ray 2026-12-11: "it should not flood us"). */
export const TENDER_ASKS_PER_ROUND = 3;
export const TENDER_ACTIONS = [
  { id: "accept", label: "Accept" },
  { id: "decline", label: "Decline" },
] as const;

export const TENDER_ASKS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_tender_asks (
  bot_id text NOT NULL,
  kind text NOT NULL,
  slug text NOT NULL,
  run_id text NOT NULL,
  message_id text NOT NULL,
  answer text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (bot_id, kind, slug)
)`;

export const TENDER_ROUNDS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_tender_rounds (
  bot_id text PRIMARY KEY,
  round_day text,
  urgent_day text
)`;

export type TenderMatch = {
  slug?: unknown;
  title?: unknown;
  institution?: unknown;
  organ_of_state?: unknown;
  department?: unknown;
  issuer?: unknown;
  closing_date?: unknown;
  deadline?: unknown;
  compliance_gaps?: unknown;
};

export type Lead = { id: string; spaceId: string; userId: string };
export type PostedAsk = { runId: string; messageId: string };

export type TenderAskDeps = {
  query: SqlQuery;
  /** The lead Stick of each space (lead-stick.ts). */
  leads: () => Promise<Lead[]>;
  /** False when the tenant's plan has no tenders plugin, or the plugin is not switched on. */
  allowed: (botId: string) => Promise<boolean>;
  /** One Pulsar call as the Stick's own account; returns the gateway's `message`. */
  pulsar: (botId: string, cmd: string, payload: Record<string, unknown>) => Promise<unknown>;
  /** Posts a pending card (a waiting run with no model turn) in the Stick's chat. */
  postAsk: (lead: Lead, text: string, detail: string) => Promise<PostedAsk | undefined>;
  /** Posts one plain line from the Stick (no card, no run). */
  postNote: (lead: Lead, text: string) => Promise<void>;
  /** Marks the card answered and ends its waiting run. */
  closeAsk: (a: { runId: string; messageId: string; answer: string }) => Promise<void>;
  /** Starts the Stick (a normal queued run) with this prompt. */
  startStick: (lead: Lead, prompt: string) => Promise<void>;
};

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/** The card's one line: what it is, who issued it and the closing date, then any missing documents. */
export function tenderAskText(kind: TenderAskKind, m: TenderMatch): { text: string; detail: string } {
  const title = str(m.title).replace(/^(Tender|Grant) Opportunity:\s*/i, "") || "Untitled";
  const who = str(m.institution) || str(m.organ_of_state) || str(m.department) || str(m.issuer);
  const closes = (str(m.closing_date) || str(m.deadline)).slice(0, 10);
  // Worded as the Stick's own find (Ray 2026-12-11: the Stick gets the credit), from a template, no model.
  const text = `I found a ${kind} that fits you: ${title}${who ? `, from ${who}` : ""}${closes ? `. It closes on ${closes}` : ""}. Shall I take it on?`;
  const gaps = Array.isArray(m.compliance_gaps) ? m.compliance_gaps.map(str).filter(Boolean) : [];
  const detail = gaps.length ? `Missing: ${gaps.join("; ")}` : "The documents on file cover it.";
  return { text, detail };
}

/** Matches ranked best first by Pulsar (ranked() in the tenders plugin): urgent ones first, then the given order. */
export function bestFirst(found: Array<{ kind: TenderAskKind; m: TenderMatch & { urgent?: unknown; days_left?: unknown } }>) {
  return found
    .map((f, i) => ({ ...f, i }))
    .sort((a, b) => Number(Boolean(b.m.urgent)) - Number(Boolean(a.m.urgent)) || a.i - b.i)
    .map(({ kind, m }) => ({ kind, m }));
}

/**
 * One look for every lead Stick (Ray 2026-12-11: never flood the owner). The daily round, once a day from
 * TENDER_ROUND_HOUR local time, posts the best TENDER_ASKS_PER_ROUND new matches as cards and one plain line for the
 * rest ("4 more matches..."). Between rounds only an urgent match (closing within a week) may come, at most one a day.
 * A tender is never raised twice. Returns how many cards were posted.
 */
export async function raiseTenderAsks(deps: TenderAskDeps, localNow: { day: string; hour: number }): Promise<number> {
  await deps.query(TENDER_ASKS_TABLE_SQL, []);
  await deps.query(TENDER_ROUNDS_TABLE_SQL, []);
  let posted = 0;
  for (const lead of await deps.leads()) {
    if (!(await deps.allowed(lead.id).catch(() => false))) continue;
    const done = (await deps.query(`SELECT round_day, urgent_day FROM sticks_tender_rounds WHERE bot_id = $1`, [lead.id])) as Array<{
      round_day: string | null;
      urgent_day: string | null;
    }>;
    const roundDue = localNow.hour >= TENDER_ROUND_HOUR && done[0]?.round_day !== localNow.day;
    const urgentOpen = done[0]?.urgent_day !== localNow.day;
    if (!roundDue && !urgentOpen) continue;
    const found: Array<{ kind: TenderAskKind; m: TenderMatch & { urgent?: unknown } }> = [];
    for (const kind of TENDER_ASK_KINDS) {
      const got = (await deps.pulsar(lead.id, "api.sticks.tenders.matches", { kind }).catch(() => undefined)) as
        | { matches?: TenderMatch[] }
        | undefined;
      for (const m of got?.matches ?? []) {
        const slug = str(m.slug);
        if (!slug) continue;
        const seen = (await deps.query(`SELECT 1 FROM sticks_tender_asks WHERE bot_id = $1 AND kind = $2 AND slug = $3`, [lead.id, kind, slug])) as unknown[];
        if (!seen.length) found.push({ kind, m });
      }
    }
    const ranked = bestFirst(found);
    const pick = roundDue ? ranked.slice(0, TENDER_ASKS_PER_ROUND) : ranked.filter((f) => f.m.urgent === true).slice(0, 1);
    if (!pick.length) {
      if (roundDue) await markRound(deps, lead.id, localNow.day, "round_day");
      continue;
    }
    for (const { kind, m } of pick) {
      const { text, detail } = tenderAskText(kind, m);
      const ask = await deps.postAsk(lead, text, detail);
      if (!ask) continue;
      await deps.query(`INSERT INTO sticks_tender_asks (bot_id, kind, slug, run_id, message_id) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, [
        lead.id,
        kind,
        str(m.slug),
        ask.runId,
        ask.messageId,
      ]);
      posted++;
    }
    if (roundDue) {
      const more = ranked.length - pick.length;
      if (more > 0) await deps.postNote(lead, moreLine(more));
      await markRound(deps, lead.id, localNow.day, "round_day");
    } else {
      await markRound(deps, lead.id, localNow.day, "urgent_day");
    }
  }
  return posted;
}

/** The one line for matches past the round's cards; the owner opens them by asking, or on the Tenders screen. */
export function moreLine(n: number): string {
  return `I found ${n} more ${n === 1 ? "match" : "matches"} today. Ask me to show ${n === 1 ? "it" : "them"}, or open Tenders and grants in your profile.`;
}

async function markRound(deps: TenderAskDeps, botId: string, day: string, column: "round_day" | "urgent_day"): Promise<void> {
  await deps.query(
    `INSERT INTO sticks_tender_rounds (bot_id, ${column}) VALUES ($1, $2) ON CONFLICT (bot_id) DO UPDATE SET ${column} = EXCLUDED.${column}`,
    [botId, day],
  );
}

/** What the Stick is told when the owner accepts: the brief from Pulsar, and to start the bid. */
export function acceptedPrompt(kind: TenderAskKind, brief: unknown): string {
  return [
    `The owner accepted this ${kind}. Pulsar made the project; here is its brief as JSON:`,
    JSON.stringify(brief ?? {}),
    `Work it with the tender-assistant skill: compliance first (name any document the owner must get), then the`,
    `responses and forms. Submit only by email from the owner's own connected mailbox, or on the portal after the`,
    `owner approves the Submit card. Never from your own address or any platform email.`,
  ].join(" ");
}

export type AnswerInput = { spaceId: string; runId: string; messageId: string; answeredByUserId: string; answer: string };

/**
 * The ask-answer hook: true when the answer was a tender card's (taken here), false for any other card. Only the
 * Stick's owner answers; any other answer, or an unknown action, is refused without touching the card.
 */
export async function answerTenderAsk(deps: TenderAskDeps, input: AnswerInput): Promise<boolean> {
  await deps.query(TENDER_ASKS_TABLE_SQL, []);
  const rows = (await deps.query(
    `SELECT a.bot_id, a.kind, a.slug, a.answer, b."spaceId" AS space_id, b."userId" AS user_id
       FROM sticks_tender_asks a JOIN bots b ON b.id = a.bot_id WHERE a.run_id = $1 AND a.message_id = $2`,
    [input.runId, input.messageId],
  )) as Array<{ bot_id: string; kind: TenderAskKind; slug: string; answer: string | null; space_id: string; user_id: string }>;
  const ask = rows[0];
  if (!ask) return false;
  const answer = input.answer.trim().toLowerCase();
  if (ask.answer || ask.space_id !== input.spaceId || ask.user_id !== input.answeredByUserId) return true;
  if (answer !== "accept" && answer !== "decline") return true;
  const claimed = (await deps.query(`UPDATE sticks_tender_asks SET answer = $3 WHERE run_id = $1 AND message_id = $2 AND answer IS NULL RETURNING 1`, [
    input.runId,
    input.messageId,
    answer,
  ])) as unknown[];
  if (!claimed.length) return true;
  const got = (await deps.pulsar(ask.bot_id, "api.sticks.tenders.answer", { kind: ask.kind, slug: ask.slug, answer })) as { project?: unknown } | undefined;
  await deps.closeAsk({ runId: input.runId, messageId: input.messageId, answer });
  if (answer === "accept") await deps.startStick({ id: ask.bot_id, spaceId: ask.space_id, userId: ask.user_id }, acceptedPrompt(ask.kind, got?.project ?? got));
  return true;
}
