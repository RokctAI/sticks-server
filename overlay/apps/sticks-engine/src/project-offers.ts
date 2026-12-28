// Old projects are easy to clear (agent queue item 822, Ray 2026-12-23: "If due date pass like with tenders system must
// offer to delete project, if it's not opportunity can offer to archive project"). Once a project's date has passed, the
// chief of staff of its business asks what should happen to it, on one card in its own chat. Plain code, no model:
//   1. A tender or grant with no record of a bid: from the morning after it closed, "Should I delete this project?"
//   2. A tender or grant whose bid went in: two weeks after it closed, "Did you win this tender?" A no deletes it.
//      A person can also mark the result on the project's page (Ray 2026-12-28): then nobody asks, and one that was lost or
//      withdrawn may be cleared from the next morning on. The tap on this card is kept as that same result.
//   3. Any other project: a week after its date, "Should I archive this project?" It can be brought back.
// Nothing is deleted or archived without the owner's tap, and Pulsar checks for itself that the tap was the owner's
// (productivity projects, /projects/clear). A project that an invoice, a payment or a time sheet names is never offered
// for deleting: the books must stay whole, so it can only be archived.
// Offers don't pester: once for each project, and again only when the owner puts it off. One is open at a time in each
// business, and at most one new one comes a day. A project without a date, or one that is finished, is never offered.
import type { BusinessChief } from "./business-chiefs.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import type { AnswerInput, Lead, PostedAsk } from "./tender-asks.js";

export const PROJECT_OFFERS_EVERY_MS = 60 * 60 * 1000;
/** Offers come in the morning: from this local hour. */
export const PROJECT_OFFER_HOUR = 8;
/** How many days after its date a project is asked about, and how long "later" is. */
export const NOT_SENT_AFTER = 1;
export const RESULT_AFTER = 14;
export const ORDINARY_AFTER = 7;
export const LATER_DAYS = 7;
export const RESULT_LATER_DAYS = 14;

export const PROJECT_OFFERS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_project_offers (
  org text NOT NULL,
  project text NOT NULL,
  bot_id text NOT NULL,
  offer text NOT NULL,
  title text NOT NULL DEFAULT '',
  source text NOT NULL DEFAULT '',
  slug text NOT NULL DEFAULT '',
  due text NOT NULL,
  run_id text NOT NULL,
  message_id text NOT NULL,
  answer text,
  sent boolean NOT NULL DEFAULT false,
  again_on text,
  posted_on text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org, project)
)`;

/** One project from Pulsar's /projects/due. */
export type DueProject = {
  name: string;
  title: string;
  company: string;
  due: string;
  from: "tender" | "grant" | null;
  slug: string;
  bid: { reference: string; at: string } | null;
  /** How the bid ended, when a person marked it. */
  result: "won" | "lost" | "withdrawn" | null;
  tasks: number;
  tasks_done: number;
  tasks_total: number;
  files: number;
  in_books: number;
};

export type OfferKind = "delete" | "result" | "archive";
export type Action = { id: string; label: string };
export type OfferCard = { offer: OfferKind; text: string; actions: Action[] };

type OfferRow = {
  org: string;
  project: string;
  bot_id: string;
  offer: OfferKind;
  title: string;
  source: string;
  slug: string;
  due: string;
  run_id: string;
  message_id: string;
  answer: string | null;
  sent: boolean;
  again_on: string | null;
  posted_on: string;
};

export type ProjectOfferDeps = {
  query: SqlQuery;
  chiefs: () => Promise<BusinessChief[]>;
  /** One call to the engine's side door of this business's Pulsar. */
  pulsar: (org: string, path: "/projects/due" | "/projects/clear", body: Record<string, unknown>) => Promise<Record<string, unknown>>;
  /** Tells Pulsar's tenders part that a bid was sent, by the owner's word. */
  bidSent: (botId: string, kind: "tender" | "grant", slug: string) => Promise<void>;
  /** Keeps the owner's tap on "Did you win this tender?" with the bid, for the person who tapped. */
  bidResult: (botId: string, kind: "tender" | "grant", slug: string, result: "won" | "lost", userId: string) => Promise<void>;
  /** The person's name in Pulsar when they own this business (record-access.ts ownerName). */
  ownerName: (org: string, userId: string) => Promise<string | undefined>;
  postCard: (lead: Lead, blocks: unknown[], task: string) => Promise<PostedAsk | undefined>;
  postNote: (lead: Lead, text: string) => Promise<void>;
  closeAsk: (a: { runId: string; messageId: string; answer: string }) => Promise<void>;
  withdrawAsk: (a: PostedAsk) => Promise<void>;
  log?: (msg: string, f: Record<string, unknown>) => void;
};

/** The card run's prompt. A model reads it only when the owner types an answer instead of tapping one. */
export const OFFER_TASK =
  "You asked your owner on a card what should happen to a project whose date has passed. Only a tap on that card " +
  "deletes or archives a project: you can't do it yourself. If they wrote their answer, ask them in one short line to " +
  "tap it on the card. If they wrote about something else, do what they ask.";

const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const count = (v: unknown) => (Number.isFinite(Number(v)) ? Math.max(0, Math.trunc(Number(v))) : 0);

/** Pulsar's list, checked; a row that says too little is left out. */
export function readDue(answer: Record<string, unknown>): DueProject[] {
  const rows = answer.ok === true && Array.isArray(answer.projects) ? (answer.projects as Array<Record<string, unknown>>) : [];
  return rows.flatMap((r) => {
    const name = text(r?.name);
    const due = text(r?.due).slice(0, 10);
    if (!name || !/^\d{4}-\d{2}-\d{2}$/.test(due)) return [];
    const bid = r.bid && typeof r.bid === "object" ? (r.bid as Record<string, unknown>) : null;
    return [
      {
        name,
        title: text(r.title) || name,
        company: text(r.company),
        due,
        from: r.from === "tender" || r.from === "grant" ? r.from : null,
        slug: text(r.slug),
        bid: bid ? { reference: text(bid.reference), at: text(bid.at).slice(0, 10) } : null,
        result: r.result === "won" || r.result === "lost" || r.result === "withdrawn" ? r.result : null,
        tasks: count(r.tasks),
        tasks_done: count(r.tasks_done),
        tasks_total: count(r.tasks_total),
        files: count(r.files),
        in_books: count(r.in_books),
      },
    ];
  });
}

export function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
/** "18 December", with the year when it isn't this one. */
export function dayWords(day: string, today: string): string {
  const [y, m, d] = day.split("-").map(Number);
  return `${d} ${MONTHS[(m ?? 1) - 1]}${day.slice(0, 4) === today.slice(0, 4) ? "" : ` ${y}`}`;
}

const many = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** What to ask about this project today, or undefined when it is too early. `sent`: the owner said a bid went in. */
export function offerFor(p: DueProject, today: string, sent = false): OfferCard | undefined {
  const about = `${p.title}${p.company ? `, for ${p.company}` : ""}.`;
  if (!p.from) {
    if (today < addDays(p.due, ORDINARY_AFTER)) return undefined;
    const done = !p.tasks_total
      ? ""
      : p.tasks_done >= p.tasks_total
        ? `, and ${p.tasks_total === 1 ? "its one task is" : `all ${p.tasks_total} of its tasks are`} done`
        : p.tasks_total === 1
          ? ", and its one task isn't done yet"
          : `, and ${p.tasks_done || "none"} of its ${p.tasks_total} tasks ${p.tasks_done > 1 ? "are" : "is"} done`;
    return {
      offer: "archive",
      text: `Should I archive this project?\n\n${about} It was due on ${dayWords(p.due, today)}${done}.`,
      actions: [
        { id: "archive", label: "Yes, archive it: It leaves your list. You can bring it back." },
        { id: "later", label: "Ask me in a week" },
        { id: "keep", label: "No, keep it: I won't ask again." },
      ],
    };
  }
  const grant = p.from === "grant";
  const bid = grant ? "application" : "bid";
  const closed = `the ${p.from} closed on ${dayWords(p.due, today)}`;
  const inBooks = "It's in your books, so it stays there.";
  if (p.result === "won") return undefined; // the work goes on
  if ((p.bid || sent) && !p.result) {
    if (today < addDays(p.due, RESULT_AFTER)) return undefined;
    const went = p.bid?.at
      ? `Your ${bid} went in on ${dayWords(p.bid.at, today)}${p.bid.reference ? `, reference ${p.bid.reference}` : ""}, and ${closed}.`
      : `You told me that ${grant ? "an application" : "a bid"} was sent, and ${closed}.`;
    return {
      offer: "result",
      text: `${grant ? "Did you get this grant?" : "Did you win this tender?"}\n\n${about} ${went}`,
      actions: [
        { id: "won", label: `Yes, we ${grant ? "got it" : "won"}: The project stays and the work goes on.` },
        p.in_books
          ? { id: "lost", label: `No, archive the project: ${inBooks}` }
          : { id: "lost", label: `No, delete the project: The record of your ${bid} stays.` },
        { id: "later", label: "Not heard yet: I'll ask again in two weeks." },
      ],
    };
  }
  if (today < addDays(p.due, NOT_SENT_AFTER)) return undefined;
  const said = p.result
    ? `${about} You marked your ${bid} as ${p.result}, and ${closed}.`
    : `${about} T${closed.slice(1)} and I have no record that ${grant ? "an application" : "a bid"} was sent.`;
  const rest: Action[] = [
    ...(p.result ? [] : [{ id: "sent", label: `We did send ${grant ? "an application: I'll ask later if you got it." : "a bid: I'll ask later if you won."}` }]),
    { id: "later", label: "Ask me in a week" },
    { id: "keep", label: "No, keep it: I won't ask again." },
  ];
  if (p.in_books) {
    return {
      offer: "archive",
      text: `Should I archive this project?\n\n${said}\n\nIt's in your books, so it can't be deleted.`,
      actions: [{ id: "archive", label: "Yes, archive it: It leaves your list. You can bring it back." }, ...rest],
    };
  }
  const along = [p.tasks ? many(p.tasks, "task") : "", p.files ? many(p.files, "file") : ""].filter(Boolean);
  const goes = along.length ? `\n\nIts ${along.join(" and ")} ${p.tasks + p.files === 1 ? "goes" : "go"} with it.` : "";
  return {
    offer: "delete",
    text: `Should I delete this project?\n\n${said}${goes}`,
    actions: [{ id: "delete", label: "Yes, delete it: You can't bring it back." }, ...rest],
  };
}

/** The card's one block. No answer is marked as the recommended one: it is the owner's own call. */
export function offerBlock(card: OfferCard): Record<string, unknown> {
  return { kind: "ask", text: card.text, recommend: false, status: "pending", actions: card.actions };
}

/** "I won't ask again", and a project whose work goes on. */
const FINAL = new Set(["keep", "won"]);
const COLUMNS = "org, project, bot_id, offer, title, source, slug, due, run_id, message_id, answer, sent, again_on, posted_on";

/**
 * One look at every business. A card whose project is no longer up for it (deleted, archived, finished or moved by
 * hand) is taken back, and one at an earlier chief comes again from the new one. Then the business's oldest project
 * that is due an offer gets one. Returns how many cards were posted.
 */
export async function raiseProjectOffers(deps: ProjectOfferDeps, localNow: { day: string; hour: number }): Promise<number> {
  await deps.query(PROJECT_OFFERS_TABLE_SQL, []);
  let posted = 0;
  for (const chief of await deps.chiefs()) {
    try {
      posted += await lookAtBusiness(deps, chief, localNow);
    } catch (error) {
      deps.log?.("project offers: a business was left out this time", { org: chief.org, error: String(error) });
    }
  }
  return posted;
}

async function lookAtBusiness(deps: ProjectOfferDeps, chief: BusinessChief, now: { day: string; hour: number }): Promise<number> {
  const answer = await deps.pulsar(chief.org, "/projects/due", {});
  if (answer.ok !== true) return 0; // Pulsar is older than this, or away: open cards stay as they are
  const due = readDue(answer);
  const rows = (await deps.query(`SELECT ${COLUMNS} FROM sticks_project_offers WHERE org = $1`, [chief.org])) as OfferRow[];
  const known = new Map(rows.map((r) => [r.project, r]));
  let open = false;
  for (const row of rows.filter((r) => r.answer === null)) {
    const p = due.find((d) => d.name === row.project);
    if (p && p.due === row.due && row.bot_id === chief.id && offerFor(p, now.day, row.sent)?.offer === row.offer) {
      open = true;
      continue;
    }
    // Claimed first: a tap at this moment wins.
    const gone = (await deps.query(`DELETE FROM sticks_project_offers WHERE run_id = $1 AND message_id = $2 AND answer IS NULL RETURNING 1`, [
      row.run_id, row.message_id,
    ])) as unknown[];
    if (!gone.length) continue;
    known.delete(row.project);
    await deps.withdrawAsk({ runId: row.run_id, messageId: row.message_id });
  }
  if (open || now.hour < PROJECT_OFFER_HOUR || [...known.values()].some((r) => r.posted_on === now.day)) return 0;
  for (const p of due) {
    const before = known.get(p.name);
    if (before && FINAL.has(before.answer ?? "")) continue;
    // Asked before: only a put-off one comes again, or one whose date was moved since and has passed again.
    if (before && before.due === p.due && !(before.again_on && before.again_on <= now.day)) continue;
    const card = offerFor(p, now.day, before?.sent ?? false);
    if (!card) continue;
    const ask = await deps.postCard(chief, [offerBlock(card)], OFFER_TASK);
    if (!ask) return 0;
    await deps.query(
      `INSERT INTO sticks_project_offers (org, project, bot_id, offer, title, source, slug, due, run_id, message_id, sent, posted_on)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT (org, project) DO UPDATE SET bot_id = EXCLUDED.bot_id, offer = EXCLUDED.offer, title = EXCLUDED.title, source = EXCLUDED.source,
         slug = EXCLUDED.slug, due = EXCLUDED.due, run_id = EXCLUDED.run_id, message_id = EXCLUDED.message_id, posted_on = EXCLUDED.posted_on,
         answer = NULL, again_on = NULL`,
      [chief.org, p.name, chief.id, card.offer, p.title, p.from ?? "", p.slug, p.due, ask.runId, ask.messageId, before?.sent ?? false, now.day],
    );
    return 1;
  }
  return 0;
}

const ANSWERS: Record<OfferKind, readonly string[]> = {
  delete: ["delete", "sent", "later", "keep"],
  archive: ["archive", "sent", "later", "keep"],
  result: ["won", "lost", "later"],
};
const CLEARS: Record<string, "delete" | "archive"> = { delete: "delete", lost: "delete", archive: "archive" };

/** The ask-answer hook: true when the answer was one of these cards', false for any other card. */
export async function answerProjectOffer(deps: ProjectOfferDeps, input: AnswerInput, today: string): Promise<boolean> {
  await deps.query(PROJECT_OFFERS_TABLE_SQL, []);
  const rows = (await deps.query(
    `SELECT ${COLUMNS.split(", ").map((c) => `o.${c}`).join(", ")}, b."spaceId" AS space_id, b."userId" AS user_id
       FROM sticks_project_offers o JOIN bots b ON b.id = o.bot_id WHERE o.run_id = $1 AND o.message_id = $2`,
    [input.runId, input.messageId],
  )) as Array<OfferRow & { space_id: string; user_id: string }>;
  const row = rows[0];
  if (!row) return false;
  const answer = input.answer.trim().toLowerCase();
  if (row.answer || row.space_id !== input.spaceId || row.user_id !== input.answeredByUserId) return true;
  if (!ANSWERS[row.offer].includes(answer) || (answer === "sent" && !row.source)) return true;
  const chief: Lead = { id: row.bot_id, spaceId: row.space_id, userId: row.user_id };
  const claimed = (await deps.query(`UPDATE sticks_project_offers SET answer = $3 WHERE run_id = $1 AND message_id = $2 AND answer IS NULL RETURNING 1`, [
    input.runId, input.messageId, answer,
  ])) as unknown[];
  if (!claimed.length) return true;
  let note = "";
  const action = CLEARS[answer];
  if (action) {
    const done = await clear(deps, row, action, input.answeredByUserId);
    if (!done.ok) {
      // Nothing changed, so the card stays open and can be tapped again.
      await deps.query(`UPDATE sticks_project_offers SET answer = NULL WHERE run_id = $1 AND message_id = $2`, [input.runId, input.messageId]);
      await deps.postNote(chief, done.note);
      return true;
    }
    note = done.note;
  }
  if (answer === "sent") {
    const again = [addDays(row.due, RESULT_AFTER), addDays(today, LATER_DAYS)].sort().at(-1)!;
    await deps.query(`UPDATE sticks_project_offers SET sent = true, again_on = $3 WHERE run_id = $1 AND message_id = $2`, [input.runId, input.messageId, again]);
    // The engine remembers it either way; Pulsar's record is what the app shows and what outlives the project.
    if (row.slug) {
      await deps.bidSent(row.bot_id, row.source as "tender" | "grant", row.slug).catch((error) => deps.log?.("project offers: the bid was not recorded in Pulsar", { org: row.org, error: String(error) }));
    }
  }
  if ((answer === "won" || answer === "lost") && row.slug) {
    await deps.bidResult(row.bot_id, row.source as "tender" | "grant", row.slug, answer, input.answeredByUserId).catch((error) => deps.log?.("project offers: the result was not recorded in Pulsar", { org: row.org, error: String(error) }));
  }
  if (answer === "later") {
    const again = addDays(today, row.offer === "result" ? RESULT_LATER_DAYS : LATER_DAYS);
    await deps.query(`UPDATE sticks_project_offers SET again_on = $3 WHERE run_id = $1 AND message_id = $2`, [input.runId, input.messageId, again]);
  }
  await deps.closeAsk({ runId: input.runId, messageId: input.messageId, answer });
  if (note) await deps.postNote(chief, note);
  return true;
}

/** Does it in Pulsar, with the name of the person who tapped. */
async function clear(deps: ProjectOfferDeps, row: OfferRow, action: "delete" | "archive", userId: string): Promise<{ ok: boolean; note: string }> {
  const by = await deps.ownerName(row.org, userId);
  if (!by) return { ok: false, note: `Only the owner of the business can ${action} a project, so nothing changed.` };
  const send = async (step: "delete" | "archive") => {
    try {
      return await deps.pulsar(row.org, "/projects/clear", { name: row.project, action: step, approved_by: by });
    } catch (error) {
      deps.log?.("project offers: Pulsar could not be reached", { org: row.org, error: String(error) });
      return { ok: false, reason: "away" } as Record<string, unknown>;
    }
  };
  const got = await send(action);
  if (got.ok === true) return { ok: true, note: "" };
  // An invoice or a time sheet came in while the card was open. Archiving is the smaller step, and it can be undone.
  if (got.reason === "in_books" && (await send("archive")).ok === true) {
    return { ok: true, note: `${row.title || "That project"} is in your books now, so I archived it instead. You can bring it back in Projects.` };
  }
  if (got.reason === "not_owner") return { ok: false, note: `Only the owner of the business can ${action} a project, so nothing changed.` };
  if (got.reason === "read_only") return { ok: false, note: "Nothing can be changed while your plan is stopped, so the project is still there." };
  return { ok: false, note: `I couldn't ${action} it just now, so nothing changed. Please tap your answer again in a while.` };
}
