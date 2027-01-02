// Two boards for every tenant (Ray 2026-12-11). The owner is assumed not to know how to run a company, so nothing here
// is set up by hand: every space with a lead Stick (the chief of staff) gets both boards.
//
// ADVISORY BOARD sits often: weekly (Monday 06:30 local, before the weekly review and the morning brief), plus an extra
// sitting when performance shifts. It advises whoever runs the company: the owner in normal mode, the chief of staff in
// operator mode. Seats: a convening chair, Market watch, Customers & sales, Funding, and a Sector expert.
//
// BOARD OF DIRECTORS sits rarely: once a quarter, plus a special sitting for a big decision above the approval limits.
// Seats: an independent Chair, Finance & audit, Risk & compliance; the owner is one director (a member, never "the
// board"); in operator mode the chief of staff is the one executive director and reports to it. It may push back on or
// block the chief of staff's big decisions; the owner and the shareholders can overrule it. It is the company's
// OPERATING board inside Sticks. The law needs the legal directors to be people, so it never claims to be the legal board.
//
// Only whoever runs the company links the two boards: the advisory board cannot call a special sitting of the directors;
// it tells the chief of staff, who calls one. The owner can call one any time by telling the chief of staff.
//
// MEMBERS ARE EPHEMERAL (Ray): board Sticks do not persist between sittings. Plain code makes them for each sitting from
// fixed role cards (same names and roles every time) and DELETES them when the sitting closes (Ray 2026-12-12: destroy
// means delete; never archived, never restorable). Their messages keep the sender's name (bot_message_received
// carries fromBotName). MINUTES are kept: the
// chair writes them to its memory, plain code stores them and feeds the last minutes to the next sitting.
//
// PERMANENT STICKS NEVER SIT THEMSELVES (Ray 2026-12-11, standing rule for every meeting): a permanent Stick that
// attends (the chief of staff at both boards, Market watch at the advisory board) sends a fresh proxy of itself, made
// with the other members and deleted with them. The proxy speaks from the permanent Stick's memory note
// BRIEF_FOR_BOARD_PATH, asks the permanent Stick live in a line or two when something is not covered (never forwarding
// the discussion), and writes a short private report to its own memory. Plain code adds that report to the permanent
// Stick's memory note BOARD_REPORTS_PATH, separate from the minutes. Permanent Sticks keep small, clean contexts.
//
// AGENDA FIRST (Ray 2026-12-11): each sitting opens with an agenda drawn up in plain code (open actions from the last
// minutes, what called the sitting, the board's standing items; a special sitting gets a short agenda around its
// decision). Every permanent Stick that sends a proxy gets the agenda and rewrites its brief for those items only; the
// board is seated once the briefs are in (or after an hour), and the minutes follow the agenda item by item.
//
// WHAT A MEMBER KNOWS (Ray 2026-12-25): each seat gets its own part of the board's knowledge (board-knowledge.ts) in its
// instructions, and its own Pulsar account before the chair starts, so that it can look the company's figures up.
//
// Credits: deciding when to sit, opening and closing a sitting, and reading calls are plain code. Model turns run only
// while a board sits. A call is a line the chief of staff writes to its memory note BOARD_CALLS_PATH (the brief and the
// review already read the numbers, so spotting a shift costs no extra turn).
import { randomUUID } from "node:crypto";

import { BOARD_REPORTS_PATH, BRIEF_FOR_BOARD_PATH, type Lead } from "./board-notes.js";
import { templateSpaces } from "./business-template-tables.js";
import { ensureMarketWatch, marketWatchId } from "./market-watch.js";
import { noteOnboardingWait, type OnboardingState } from "./onboarding-gate.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { MICROS_PER_CREDIT } from "./pulsar-credits.js";
import { ensureStickSetup } from "./stick-setup.js";

/** The skill's name as a Stick finds it (skills/bbbee/skill.json); boards.test.ts holds the two together. */
export const BBBEE_SKILL_NAME = "B-BBEE";

export type BoardKind = "advisory" | "directors";
/** A seat is either made fresh from its role card, or is the proxy of a permanent Stick ("chief" or "market"). */
export type Permanent = "chief" | "market";
export type Seat = { key: string; name: string; card: string; proxyOf?: Permanent };

const NEVER =
  "You never contact customers, suppliers or anyone outside the company, change company records, buy, pay, sign or send " +
  "anything. You are a Stick, never a bot, and you never name the engine.";

export const ADVISORY_SEATS: Seat[] = [
  {
    key: "chair",
    name: "Advisory chair",
    card:
      "You chair the company's advisory board for this sitting. The board advises whoever runs the company; it does not " +
      "decide. Run the sitting: ask each member for their view with message_bot, keep it short, and agree at most three " +
      "pieces of advice.",
  },
  { key: "market", name: "Market watch (proxy)", card: "", proxyOf: "market" },
  {
    key: "sales",
    name: "Customers & sales",
    card:
      "You look at the company's customers and sales from Pulsar: who buys, who stopped, the pipeline, prices and " +
      "margins, and what customers complain about. Say what to do about the biggest gap.",
  },
  {
    key: "funding",
    name: "Funding",
    card:
      "You look for money the company could win or borrow: grants, tenders and loans that fit it, and what the company " +
      "needs ready to get them (compliance documents, track record). Say which one to go for and why.",
  },
  {
    key: "sector",
    name: "Sector expert",
    card:
      "You know the company's industry (read it from the plan and Pulsar). You say how successful companies in this " +
      "sector run, what this company does differently, and the one change that would matter most.",
  },
];

/**
 * What the Funding seat may say about investors (Ray 2026-12-24: only rarely, and only to an owner who is open to them).
 * The platform decides whether the owner is asked (tenders_equity, equity-asks.ts); the board never does.
 */
export const INVESTORS_CLOSED = "The owner is not looking for investors: never bring up investors, equity or selling a share of the company.";
export const INVESTORS_OPEN =
  "The owner is open to investors, but they are the last resort, because an investor gets a share of the company. Only when " +
  "one named need is more than tenders, grants and a loan together can bring, ask the chair to give the chief of staff the " +
  "action 'check investors with tenders_equity', with the need, the amount in rand and what each of the other three could " +
  "bring. Name no funder and promise nothing.";

export const DIRECTOR_SEATS: Seat[] = [
  {
    key: "chair",
    name: "Board chair",
    card:
      "You are the independent chair of the company's operating board of directors for this sitting. You are not the " +
      "legal board: the company's legal directors are people. Run the sitting: hear the chief of staff's report or the " +
      "decision put to the board, ask Finance & audit and Risk & compliance for their view with message_bot, then " +
      "record for each item one of approve, push back (with what must change) or block (with the reason). The owner " +
      "is a director: give the owner's view the weight of one director, and the owner and the shareholders can always " +
      "overrule the board.",
  },
  {
    key: "finance",
    name: "Finance & audit",
    card:
      "You are the board's finance and audit director. From Pulsar only (never work a number out yourself): cash, " +
      "margins, money owed both ways, and whether the books can be trusted. Say whether the company can afford what " +
      "is proposed and what it does to cash.",
  },
  {
    key: "risk",
    name: "Risk & compliance",
    card:
      "You are the board's risk and compliance director: laws, tax (SARS deadlines and compliance status), B-BBEE, " +
      "contracts, safety and the company's reputation. Say what could go wrong with what is proposed and how to avoid it. " +
      `In a South African company, read the ${BBBEE_SKILL_NAME} skill (skill_read) before you speak when the company's B-BBEE level counts: ` +
      "its turnover nears a limit, who owns it changes, or a tender or a customer asks for a level. Otherwise leave it out.",
  },
];

export const CHIEF_PROXY_SEAT: Seat = { key: "chief", name: "Chief of staff (proxy)", card: "", proxyOf: "chief" };
export const PERMANENT_NAME: Record<Permanent, string> = { chief: "the chief of staff", market: "Market watch" };
/** The proxy's memory note its private report goes in. */
export const PROXY_REPORT_PATH = "report.md";

/** The card of a proxy for a permanent Stick at one sitting. Pure; tested. */
export function proxyCard(of: Permanent, permanentId: string, brief: string): string {
  const who = PERMANENT_NAME[of];
  return [
    `You attend this board sitting holding the proxy of ${who} (Stick ${permanentId}), which never attends itself.`,
    "Speak from the brief below: give its positions and findings, ask for what it asks for, and answer the board's",
    `questions from it. When something comes up that the brief does not cover, ask ${who} right then with message_bot in`,
    "one or two short lines (the question and the options) and use its answer; never send it the board's discussion.",
    `When the sitting ends, write a private report for ${who} to your memory note ${PROXY_REPORT_PATH}: decisions taken,`,
    `actions given to ${who}, concerns raised and how the board leaned. At most 12 lines. The report is not the minutes.`,
    `\nBrief:\n${brief || "(no brief: commit to nothing, listen and report)"}`,
  ].join(" ");
}

export const SEATS: Record<BoardKind, Seat[]> = { advisory: [...ADVISORY_SEATS, CHIEF_PROXY_SEAT], directors: [...DIRECTOR_SEATS, CHIEF_PROXY_SEAT] };
export const BOARD_TITLE: Record<BoardKind, string> = { advisory: "Advisory board", directors: "Board of directors" };

/** Board Sticks are made per sitting: `sticks-board:<sitting id>:<seat>`. */
export const BOARD_SPAWN_PREFIX = "sticks-board:";
export const boardSpawnKey = (sittingId: string, seat: string) => `${BOARD_SPAWN_PREFIX}${sittingId}:${seat}`;
export const BOARD_COLOR = "#8A7FD4";

/** The chair's memory note the minutes go in; plain code reads it when the sitting closes. */
export const MINUTES_PATH = "minutes.md";
/** The chief of staff's memory note for calling a sitting. One call per line: "advisory: <why>" or "directors: <why>". */
export const BOARD_CALLS_PATH = "board-calls.md";

/** Extra sittings: at most one advisory every 3 days and one special directors' sitting a day. */
export const EXTRA_GAP_MS: Record<BoardKind, number> = { advisory: 3 * 86_400_000, directors: 86_400_000 };
/** Permanent Sticks get this long to brief their proxies on the agenda before the board is seated anyway. */
export const BRIEFING_MAX_MS = 3_600_000;
/** A sitting closes once its chair has written minutes, or after this long whatever happened. */
export const SITTING_MAX_MS = 3 * 3_600_000;
/**
 * A sitting that closes with no minutes did not happen: its members spent credits and nothing came of it. Without a
 * pause the same reason calls the board again (a special directors' sitting every day), so each failure in a row
 * makes the board wait longer before it sits again: 7 days, then 14, then 28 at most (Ray 2026-12-18: the hub's
 * meetings could not start and kept using tokens). The pause ends after one sitting that writes minutes.
 */
export const NO_MINUTES = "No minutes were written.";
export const FAILED_PAUSE_MS = 7 * 86_400_000;
export const FAILED_PAUSE_MAX_MS = 28 * 86_400_000;

/** Whether a closed sitting wrote no minutes. Pure; tested. */
export const sittingFailed = (r: { closed_at: Date | string | null; minutes: string | null }) => r.closed_at != null && (r.minutes ?? "").trim().endsWith(NO_MINUTES);

/**
 * When the board may sit again after failed sittings, or undefined when it is not paused. `mine` is this board's
 * sittings in the space, newest first. Pure; tested.
 */
export function pausedUntil(mine: Array<{ closed_at: Date | string | null; minutes: string | null }>): Date | undefined {
  const closed = mine.filter((r) => r.closed_at != null);
  let streak = 0;
  while (streak < closed.length && sittingFailed(closed[streak]!)) streak++;
  if (!streak) return undefined;
  const pause = Math.min(FAILED_PAUSE_MS * 2 ** (streak - 1), FAILED_PAUSE_MAX_MS);
  return new Date(new Date(closed[0]!.closed_at!).getTime() + pause);
}

/** The thresholds the chief of staff uses to call the advisory board. */
export const REVENUE_SHIFT_PERCENT = 15;

export const BOARDS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_board_sittings (
  id text PRIMARY KEY,
  space_id text NOT NULL,
  board text NOT NULL,
  reason text NOT NULL,
  regular boolean NOT NULL,
  seats jsonb NOT NULL DEFAULT '{}'::jsonb,
  proxies jsonb NOT NULL DEFAULT '{}'::jsonb,
  agenda text NOT NULL DEFAULT '',
  phase text NOT NULL DEFAULT 'briefing',
  opened_at timestamptz NOT NULL DEFAULT now(),
  seated_at timestamptz,
  closed_at timestamptz,
  minutes text
)`;
/** One statement per query: Prisma's raw query fails on several at once ("reading 'map'"). */
export const BOARDS_COST_SQL = `ALTER TABLE sticks_board_sittings ADD COLUMN IF NOT EXISTS used_micros bigint`;

/** What the chief of staff's brief and review add, so a shift or a big decision calls the right board. Pure; tested. */
export function boardCallRule(): string {
  return [
    `Boards: the company has an advisory board and an operating board of directors. If revenue moved ${REVENUE_SHIFT_PERCENT}%`,
    "or more against the same point last month, or a scorecard number turned Behind or Off track, add a line",
    `'advisory: <what moved>' to your memory note ${BOARD_CALLS_PATH}. Before you go ahead with a decision above the`,
    `approval limits, or when the owner asks for a board meeting, add 'directors: <the decision>' to ${BOARD_CALLS_PATH}`,
    `and wait for the board's minutes. You never sit on a board yourself: a proxy of you goes. Keep your memory note`,
    `${BRIEF_FOR_BOARD_PATH} current in a few lines (your positions, the key numbers, what you ask the boards for); the`,
    `proxy asks you in a line or two when something is not covered: answer it briefly. Its private reports arrive in ${BOARD_REPORTS_PATH}: act on what it says you owe.`,
    "If the board blocks a decision, do not go ahead unless the owner or the",
    "shareholders overrule it. Share each board's advice and decisions in your next brief in one or two lines.",
  ].join(" ");
}

/** Parses the calls note into calls. Unknown lines are ignored. Pure; tested. */
export function parseCalls(note: string): Array<{ board: BoardKind; reason: string }> {
  const out: Array<{ board: BoardKind; reason: string }> = [];
  for (const raw of note.split("\n")) {
    const m = /^\s*[-*]?\s*(advisory|directors)\s*:\s*(.+)$/i.exec(raw);
    if (m) out.push({ board: m[1]!.toLowerCase() as BoardKind, reason: m[2]!.trim().slice(0, 500) });
  }
  return out;
}

/** Local date parts of `at` in a time zone. */
function local(at: Date, tz: string): { y: number; m: number; d: number; day: number; minutes: number } {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "numeric", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(at)
      .map((x) => [x.type, x.value]),
  );
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  return { y: +p.year!, m: +p.month!, d: +p.day!, day: days.indexOf(String(p.weekday)), minutes: +p.hour! * 60 + +p.minute! };
}

/**
 * Whether a regular sitting is due. Advisory: on a Monday from 06:30 local, once a week. Directors: from 08:00 local on
 * the first day of a quarter (or any later day of that quarter if it was missed), once a quarter. Pure; tested.
 */
export function regularDue(board: BoardKind, lastRegular: Date | undefined, now: Date, tz: string): boolean {
  const n = local(now, tz);
  if (board === "advisory") {
    if (n.day !== 1 || n.minutes < 6 * 60 + 30) return false;
    return !lastRegular || now.getTime() - lastRegular.getTime() > 6 * 86_400_000;
  }
  const quarter = (x: { y: number; m: number }) => x.y * 4 + Math.floor((x.m - 1) / 3);
  if (lastRegular && quarter(local(lastRegular, tz)) === quarter(n)) return false;
  const firstDay = (n.m - 1) % 3 === 0 && n.d === 1;
  return !firstDay || n.minutes >= 8 * 60;
}

/** The chair's papers for one sitting. Pure; tested. */
export function sittingPrompt(args: {
  board: BoardKind;
  reason: string;
  agenda: string;
  operator: boolean;
  members: Array<{ id: string; seat: Seat }>;
  lastMinutes?: string;
}): string {
  const { board, reason, agenda, operator, members, lastMinutes } = args;
  const runner = operator ? "the chief of staff, who runs the company as its operator" : "the owner, who runs the company";
  const who = members.filter((m) => m.seat.key !== "chair").map((m) => `${m.seat.name} (Stick ${m.id})`).join(", ");
  const proxies = members.filter((m) => m.seat.proxyOf);
  const cos = proxies.length ? ` ${proxies.map((m) => m.seat.name).join(" and ")} hold proxies; when the sitting ends, tell each of them so they write their reports.` : "";
  const people =
    board === "directors"
      ? `The owner is one director. ${operator ? "The chief of staff is the executive director and reports to the board; its proxy reports for it." : "The owner runs the company and reports to the board."}${cos}`
      : `The board advises ${runner}.${cos}`;
  return [
    `${BOARD_TITLE[board]} sitting. Why it sits: ${reason}.`,
    `Agenda (take the items in order; the proxies were briefed on it):\n${agenda}\n`,
    `Members you can ask with message_bot: ${who}. ${people}`,
    lastMinutes ? `Minutes of the last sitting (check what was agreed and follow up open actions):\n${lastMinutes}\n` : "This is the board's first sitting.",
    "Use today's numbers from Pulsar only.",
    `When done, write the minutes to your memory note ${MINUTES_PATH}, following the agenda item by item: date, who sat, for each item the advice or`,
    "decision (approve, push back or block, with the reason), and open actions with who does them. Keep it under 25",
    "lines. Then reply with the minutes. The board's members are made for this sitting only; what is not in the",
    "minutes is forgotten.",
  ].join(" ");
}

export type BoardDeps = {
  query: SqlQuery;
  /** A Stick's memory note, readable (stick-notes.ts); "" when it wrote none. */
  readNote: (botId: string, path: string) => Promise<string>;
  leads: () => Promise<Lead[]>;
  isOperator: (lead: Lead) => Promise<boolean>;
  /** Starts a run of a Stick with a prompt (no card, no wait). */
  startStick: (stick: Lead, prompt: string) => Promise<void>;
  /** Posts a line into a Stick's chat, as that Stick, with no model turn. */
  postNote: (stick: Lead, text: string) => Promise<void>;
  /** Whether the business finished onboarding (onboarding-gate.ts); a board sits only when it is done. */
  onboarding: (lead: Lead) => Promise<OnboardingState>;
  /** Whether this lead's space is a business. The hub team's space is not: boards belong to a business, and its chief of
   *  staff speaks about them, never the senior chief of staff (Ray 2026-12-26). */
  business: (lead: Lead) => Promise<boolean>;
  /** What a seat knows for this business (board-knowledge.ts), and a note of which version this sitting used. */
  knowledge: (lead: Lead, sitting: { id: string; board: BoardKind }) => Promise<(seat: string) => string>;
  /** Gives the new members their Pulsar accounts now. Without it they wait up to a quarter of an hour, and speak first. */
  accounts: () => Promise<void>;
  /** Whether the owner has switched on "open to investors"; false when Pulsar can't say. */
  investors: (lead: Lead) => Promise<boolean>;
  /** The clock of the business that a lead leads (day-limit.ts clockOf). */
  timezone: (leadId: string) => Promise<string>;
};

type SittingRow = { id: string; space_id: string; board: BoardKind; reason: string; regular: boolean; seats: Record<string, string>; proxies?: Record<string, string>; agenda?: string; phase?: string; opened_at: Date; seated_at?: Date | null; closed_at: Date | null; minutes: string | null };

/** Puts a proxy's report first in its permanent Stick's reports note, keeping the last 10. */
async function appendReport({ query, readNote }: BoardDeps, lead: Lead, report: string, now: Date): Promise<void> {
  const old = await readNote(lead.id, BOARD_REPORTS_PATH);
  const parts = [report, ...old.split("\n---\n").filter((x) => x.trim())].slice(0, 10);
  await query(
    `INSERT INTO memory_documents (id, "spaceId", "userId", "botId", scope, path, content, revision, "createdAt", "updatedAt")
     VALUES ($1, $2, $3, $4, 'bot', $5, $6, 1, $7, $7)
     ON CONFLICT ("spaceId", scope, "botId", path) DO UPDATE SET content = EXCLUDED.content, "updatedAt" = EXCLUDED."updatedAt"`,
    [randomUUID(), lead.spaceId, lead.userId, lead.id, BOARD_REPORTS_PATH, parts.join("\n---\n"), now],
  );
}

/** The permanent Stick behind a proxy seat, made when missing. */
async function permanentId(query: SqlQuery, lead: Lead, of: Permanent, now: Date): Promise<string> {
  if (of === "chief") return lead.id;
  return (await marketWatchId(query, lead.spaceId)) ?? (await ensureMarketWatch(query, lead, now));
}

/** Makes the seat Sticks for a sitting, owned by the space's owner. Proxies carry their permanent Stick's brief. */
async function seatSticks({ query, readNote }: BoardDeps, lead: Lead, sittingId: string, board: BoardKind, now: Date, investors: boolean, knows: (seat: string) => string): Promise<Array<{ id: string; seat: Seat; permanent?: string }>> {
  const out: Array<{ id: string; seat: Seat; permanent?: string }> = [];
  for (const seat of SEATS[board]) {
    const id = randomUUID();
    let card = seat.key === FUNDING_SEAT ? `${seat.card} ${investors ? INVESTORS_OPEN : INVESTORS_CLOSED}` : seat.card;
    let permanent: string | undefined;
    if (seat.proxyOf) {
      permanent = await permanentId(query, lead, seat.proxyOf, now);
      card = proxyCard(seat.proxyOf, permanent, (await readNote(permanent, BRIEF_FOR_BOARD_PATH)).trim().slice(0, 4000));
    }
    await query(
      `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "spawnKey", "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)`,
      [id, lead.spaceId, lead.userId, seat.name, BOARD_TITLE[board], [`${card} ${NEVER}`, seat.proxyOf ? "" : knows(seat.key)].filter(Boolean).join("\n\n"), BOARD_COLOR, boardSpawnKey(sittingId, seat.key), now],
    );
    await ensureStickSetup(query, { id, spaceId: lead.spaceId, userId: lead.userId }, now);
    out.push({ id, seat, permanent });
  }
  return out;
}

const FUNDING_SEAT = "funding";
/** Standing items each board covers at a regular sitting. */
export const STANDING_ITEMS: Record<BoardKind, string[]> = {
  advisory: ["The market since the last sitting", "Customers and sales", "Funding, grants and tenders worth going for", "How companies in this sector are doing it better"],
  directors: ["Performance against the quarter's goals", "Cash, books and audit", "Risks, compliance and tax", "The chief of staff's plans for next quarter"],
};

/**
 * The chair's agenda (Ray 2026-12-11: "board meetings need agenda"), drawn up in plain code before the sitting: open
 * actions from the last minutes, what called the sitting, then the board's standing items. A special sitting gets a
 * short agenda around the decision that called it. Pure; tested.
 */
export function buildAgenda(board: BoardKind, regular: boolean, reasons: string[], lastMinutes?: string): string[] {
  const items: string[] = [];
  if (lastMinutes) items.push("Open actions from the last minutes");
  for (const r of reasons) items.push(regular ? `Raised: ${r}` : `Decision: ${r}`);
  if (regular) items.push(...STANDING_ITEMS[board]);
  else if (board === "directors") items.push("Risks and cost of the decision", "Approve, push back or block");
  else items.push("Is it the market or the company?", "Advice to whoever runs the company");
  return items;
}

export const agendaText = (items: string[]) => items.map((x, i) => `${i + 1}. ${x}`).join("\n");

/** What a permanent Stick gets before a sitting, so its proxy carries only what the agenda needs. Pure; tested. */
export function briefingPrompt(board: BoardKind, agenda: string): string {
  return [
    `The ${BOARD_TITLE[board].toLowerCase()} sits soon. Agenda:\n${agenda}\n`,
    `A proxy of you will attend. Rewrite your memory note ${BRIEF_FOR_BOARD_PATH} for this agenda only, item by item, in at`,
    "most 12 lines: your position, the facts or numbers behind it, and what you ask for. Leave out anything not on the",
    "agenda. Do not reply with the brief; just save it.",
    // The members open less of the books than the chief of staff does, so the figures a director needs come with the brief.
    board === "directors"
      ? "Include, from Pulsar only and each with its date: cash in the bank, what customers owe, what the company owes, and what is due in the next 13 weeks. Name the ones you can't open."
      : "",
  ].filter(Boolean).join(" ");
}

async function noteUpdatedAt(query: SqlQuery, botId: string, path: string): Promise<Date | undefined> {
  const rows = (await query(`SELECT "updatedAt" FROM memory_documents WHERE "botId" = $1 AND scope = 'bot' AND path = $2 LIMIT 1`, [botId, path])) as Array<{ updatedAt: Date }>;
  return rows[0] ? new Date(rows[0].updatedAt) : undefined;
}

/** The permanent Sticks that send a proxy to a board. */
async function permanentsFor(query: SqlQuery, lead: Lead, board: BoardKind, now: Date): Promise<string[]> {
  const out: string[] = [];
  for (const seat of SEATS[board]) if (seat.proxyOf) out.push(await permanentId(query, lead, seat.proxyOf, now));
  return out;
}

/** Opens a sitting: draws up the agenda and asks each permanent Stick to brief its proxy. Returns the sitting id. */
export async function openSitting(deps: BoardDeps, lead: Lead, board: BoardKind, reasons: string[], regular: boolean, now: Date = new Date()): Promise<string> {
  const { query } = deps;
  const id = randomUUID();
  const last = (await query(
    `SELECT minutes FROM sticks_board_sittings WHERE space_id = $1 AND board = $2 AND minutes IS NOT NULL ORDER BY opened_at DESC LIMIT 1`,
    [lead.spaceId, board],
  )) as Array<{ minutes: string }>;
  const agenda = agendaText(buildAgenda(board, regular, reasons, last[0]?.minutes));
  const reason = reasons.length ? reasons.join("; ") : regular ? (board === "advisory" ? "the weekly sitting" : "the quarterly sitting") : "called";
  await query(`INSERT INTO sticks_board_sittings (id, space_id, board, reason, regular, agenda, phase, opened_at) VALUES ($1, $2, $3, $4, $5, $6, 'briefing', $7)`, [
    id, lead.spaceId, board, reason, regular, agenda, now,
  ]);
  for (const p of await permanentsFor(query, lead, board, now)) await deps.startStick({ ...lead, id: p }, briefingPrompt(board, agenda));
  return id;
}

/** Seats the board once its permanent Sticks have briefed their proxies (or the briefing time is up). */
export async function seatSitting(deps: BoardDeps, lead: Lead, s: SittingRow, now: Date = new Date()): Promise<boolean> {
  const { query } = deps;
  const opened = new Date(s.opened_at).getTime();
  if (now.getTime() - opened < BRIEFING_MAX_MS) {
    for (const p of await permanentsFor(query, lead, s.board, now)) {
      const at = await noteUpdatedAt(query, p, BRIEF_FOR_BOARD_PATH);
      if (!at || at.getTime() < opened) return false;
    }
  }
  const last = (await query(
    `SELECT minutes FROM sticks_board_sittings WHERE space_id = $1 AND board = $2 AND minutes IS NOT NULL ORDER BY opened_at DESC LIMIT 1`,
    [lead.spaceId, s.board],
  )) as Array<{ minutes: string }>;
  // Neither may stop a sitting: without them the members have what they had before, their card.
  const knows = await deps.knowledge(lead, { id: s.id, board: s.board }).catch(() => () => "");
  const investors = s.board === "advisory" && (await deps.investors(lead).catch(() => false));
  const members = await seatSticks(deps, lead, s.id, s.board, now, investors, knows);
  await deps.accounts().catch(() => undefined);
  const seats = Object.fromEntries(members.map((m) => [m.seat.key, m.id]));
  const proxies = Object.fromEntries(members.filter((m) => m.permanent).map((m) => [m.seat.key, m.permanent]));
  await query(`UPDATE sticks_board_sittings SET seats = $2, proxies = $3, phase = 'sitting', seated_at = $4 WHERE id = $1`, [s.id, JSON.stringify(seats), JSON.stringify(proxies), now]);
  const chair = members.find((m) => m.seat.key === "chair")!;
  const prompt = sittingPrompt({ board: s.board, reason: s.reason, agenda: s.agenda ?? "", operator: await deps.isOperator(lead), members, lastMinutes: last[0]?.minutes });
  await deps.startStick({ id: chair.id, spaceId: lead.spaceId, userId: lead.userId }, prompt);
  return true;
}

/**
 * Deletes a sitting's Sticks for good: the Stick, its chat, memory and computer go with it (database cascades).
 * chat_group_members has no cascade, so its rows go first. Only the minutes and the proxies' reports are kept. Their
 * Pulsar accounts are switched off within half an hour (stick-account-close.ts).
 */
export async function deleteSittingSticks(query: SqlQuery, ids: string[]): Promise<void> {
  if (!ids.length) return;
  await query(`DELETE FROM chat_group_members WHERE "botId" = ANY($1)`, [ids]);
  await query(`DELETE FROM bots WHERE id = ANY($1) AND "spawnKey" LIKE '${BOARD_SPAWN_PREFIX}%'`, [ids]);
}

/** Closes a sitting: keeps the minutes, hands them to whoever runs the company, and deletes the members. */
export async function closeSitting(deps: BoardDeps, lead: Lead, s: SittingRow, now: Date = new Date()): Promise<boolean> {
  const { query } = deps;
  const minutes = (await deps.readNote(s.seats.chair ?? "", MINUTES_PATH)).trim();
  const reports: Array<{ permanent: string; text: string }> = [];
  for (const [seat, permanent] of Object.entries(s.proxies ?? {})) {
    reports.push({ permanent, text: (await deps.readNote(s.seats[seat] ?? "", PROXY_REPORT_PATH)).trim() });
  }
  const waiting = !minutes || reports.some((r) => !r.text);
  if (waiting && now.getTime() - new Date(s.seated_at ?? s.opened_at).getTime() < SITTING_MAX_MS) return false;
  const kept = minutes || `${BOARD_TITLE[s.board]} sat for: ${s.reason}. ${NO_MINUTES}`;
  await query(`UPDATE sticks_board_sittings SET closed_at = $2, minutes = $3 WHERE id = $1`, [s.id, now, kept]);
  // A sitting that wrote no minutes posts nothing: an empty "minutes" note only cluttered the lead's page (Ray, 2026-12-12).
  if (minutes) await deps.postNote(lead, `${BOARD_TITLE[s.board]} minutes\n${minutes}`);
  // Each proxy's private report goes to its permanent Stick's memory only, never into the minutes.
  for (const r of reports) {
    if (r.text) await appendReport(deps, { ...lead, id: r.permanent }, `${now.toISOString().slice(0, 10)} ${BOARD_TITLE[s.board]}\n${r.text}`, now);
  }
  await clearSitting(query, s);
  return true;
}

/** Notes what a closed sitting cost and deletes its members. */
async function clearSitting(query: SqlQuery, s: SittingRow): Promise<void> {
  const members = Object.values(s.seats ?? {});
  await query(`UPDATE sticks_board_sittings SET used_micros = $2 WHERE id = $1`, [s.id, await sittingMicros(query, members)]);
  await deleteSittingSticks(query, members);
}

/** Ends a sitting that should never have been: no minutes, nothing posted, its members gone. */
async function dropSitting(query: SqlQuery, s: SittingRow, now: Date): Promise<void> {
  await query(`UPDATE sticks_board_sittings SET closed_at = $2, minutes = $3 WHERE id = $1`, [s.id, now, `${BOARD_TITLE[s.board]} sat for: ${s.reason}. ${NO_MINUTES}`]);
  await clearSitting(query, s);
}

/**
 * What a sitting's members spent, in micro-dollars, read before they are deleted (Ray 2026-12-12: the usage page
 * shows how much each meeting cost). Plain code: sums the members' credit runs.
 */
export async function sittingMicros(query: SqlQuery, ids: string[]): Promise<number> {
  if (!ids.length) return 0;
  // Runs from before stick_id existed are matched through sticks_credit_run_bots, so older sittings can be costed too.
  const rows = (await query(
    `SELECT COALESCE(SUM(r.used_micros), 0) AS used FROM sticks_credit_runs r
      WHERE r.stick_id = ANY($1) OR r.run_id IN (SELECT run_id FROM sticks_credit_run_bots WHERE bot_id = ANY($1))`,
    [ids],
  ).catch(() => [])) as Array<{ used: string | number }>;
  return Number(rows[0]?.used ?? 0);
}

/** Who sat: each seat's Stick id (deleted after the sitting) and the seat's name, e.g. "Board chair". */
export type Attendee = { id: string; name: string };
export type MeetingCost = { id: string; board: BoardKind; title: string; reason: string; opened_at: string; closed_at: string | null; credits: number | null; attendees: Attendee[] };

/** Each sitting in the last [days] with its cost in credits (null while it still sits). Pure mapping over rows. */
export async function meetingCosts(query: SqlQuery, spaceId: string, days = 30, now: Date = new Date()): Promise<MeetingCost[]> {
  await query(BOARDS_TABLE_SQL, []);
  await query(BOARDS_COST_SQL, []);
  const since = new Date(now.getTime() - days * 86_400_000);
  const rows = (await query(
    `SELECT id, board, reason, opened_at, closed_at, used_micros, seats FROM sticks_board_sittings WHERE space_id = $1 AND opened_at >= $2 ORDER BY opened_at DESC`,
    [spaceId, since],
  )) as Array<{ id: string; board: BoardKind; reason: string; opened_at: Date | string; closed_at: Date | string | null; used_micros: string | number | null; seats?: Record<string, string> | null }>;
  const iso = (d: Date | string | null) => (d == null ? null : new Date(d).toISOString());
  return rows.map((r) => ({
    id: r.id,
    board: r.board,
    title: BOARD_TITLE[r.board],
    reason: r.reason,
    opened_at: iso(r.opened_at)!,
    closed_at: iso(r.closed_at),
    credits: r.used_micros == null ? null : Math.ceil(Number(r.used_micros) / MICROS_PER_CREDIT),
    // Their cost belongs to the meeting, so the app leaves these Sticks out of "By Stick" (Ray 2026-12-12).
    attendees: Object.entries(r.seats ?? {}).map(([seat, id]) => ({ id, name: SEATS[r.board]?.find((s) => s.key === seat)?.name ?? seat })),
  }));
}

/**
 * One plain-code pass (no model turns): closes finished sittings, reads the chief of staff's calls, and opens regular
 * or called sittings. One open sitting per board per space at a time.
 */
export async function boardsPass(deps: BoardDeps, now: Date = new Date()): Promise<{ opened: number; closed: number }> {
  const { query } = deps;
  await query(BOARDS_TABLE_SQL, []);
  await query(BOARDS_COST_SQL, []);
  // Sittings closed before costs were recorded show a dash: cost them once from the runs their Sticks made.
  const uncosted = (await query(`SELECT id, seats FROM sticks_board_sittings WHERE closed_at IS NOT NULL AND used_micros IS NULL`, [])) as Array<{ id: string; seats: Record<string, string> }>;
  for (const u of uncosted) await query(`UPDATE sticks_board_sittings SET used_micros = $2 WHERE id = $1`, [u.id, await sittingMicros(query, Object.values(u.seats ?? {}))]);
  // Sittings closed before deletion was the rule left their Sticks archived: delete those too.
  const left = (await query(`SELECT id FROM bots WHERE "archivedAt" IS NOT NULL AND "spawnKey" LIKE '${BOARD_SPAWN_PREFIX}%'`, [])) as Array<{ id: string }>;
  await deleteSittingSticks(query, left.map((r) => r.id));
  let opened = 0;
  let closed = 0;
  const fromTemplate = await templateSpaces(query);
  for (const lead of await deps.leads()) {
    const rows = (await query(`SELECT * FROM sticks_board_sittings WHERE space_id = $1 ORDER BY opened_at DESC LIMIT 50`, [lead.spaceId])) as SittingRow[];
    // The hub team has no boards, and its lead gets no word about them: no sitting, no minutes, no note that they wait.
    if (!(await deps.business(lead))) {
      for (const s of rows.filter((r) => !r.closed_at)) {
        await dropSitting(query, s, now);
        closed++;
      }
      continue;
    }
    const open = new Set<BoardKind>();
    for (const s of rows.filter((r) => !r.closed_at)) {
      if (s.phase === "briefing") {
        await seatSitting(deps, lead, s, now);
        open.add(s.board);
      } else if (await closeSitting(deps, lead, s, now)) closed++;
      else open.add(s.board);
    }
    const note = await deps.readNote(lead.id, BOARD_CALLS_PATH);
    const calls = parseCalls(note);
    if (note.trim()) await query(`UPDATE memory_documents SET content = '', "updatedAt" = $2 WHERE "botId" = $1 AND scope = 'bot' AND path = $3`, [lead.id, now, BOARD_CALLS_PATH]);
    // A board sits only once the business has finished onboarding: its sittings work from the plan onboarding sets up.
    // Calls made before then are dropped above, not kept for later.
    const ready = await deps.onboarding(lead).catch((): OnboardingState => "unknown");
    await noteOnboardingWait(query, lead, ready, deps.postNote).catch(() => false);
    if (ready !== "done") continue;
    for (const board of ["advisory", "directors"] as BoardKind[]) {
      if (open.has(board)) continue;
      const mine = rows.filter((r) => r.board === board);
      // After sittings that wrote no minutes, the board waits (pausedUntil) instead of sitting again at once.
      const until = pausedUntil(mine);
      if (until && now.getTime() < until.getTime()) continue;
      const lastRegular = mine.find((r) => r.regular)?.opened_at;
      const lastExtra = mine.find((r) => !r.regular)?.opened_at;
      const call = calls.filter((c) => c.board === board);
      // Started from a template: its advisory board sits only when it is called (business-template-tables.ts).
      const regular = board === "directors" || !fromTemplate.has(lead.spaceId);
      if (regular && regularDue(board, lastRegular ? new Date(lastRegular) : undefined, now, await deps.timezone(lead.id))) {
        await openSitting(deps, lead, board, call.map((c) => c.reason), true, now);
        opened++;
      } else if (call.length && (!lastExtra || now.getTime() - new Date(lastExtra).getTime() >= EXTRA_GAP_MS[board])) {
        await openSitting(deps, lead, board, call.map((c) => c.reason), false, now);
        opened++;
      }
    }
  }
  return { opened, closed };
}
