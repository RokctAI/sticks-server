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
// fixed role cards (same names and roles every time) and archives them when the sitting closes. MINUTES are kept: the
// chair writes them to its memory, plain code stores them and feeds the last minutes to the next sitting.
//
// THE CHIEF OF STAFF NEVER SITS ITSELF (Ray 2026-12-11): each sitting gets a fresh "Chief of staff (delegate)" made
// with the other members. Its brief is the permanent chief of staff's memory note BRIEF_FOR_BOARD_PATH (positions,
// numbers, what it asks for), which the chief of staff keeps current in the turns it already runs. The delegate holds
// the chief of staff's proxy (Ray): when something comes up that the brief does not cover, it asks the permanent chief
// of staff right then in a line or two, never forwarding the board's discussion. It writes a short private report (decisions, actions given
// to the chief of staff, concerns, how the board leaned) to its own memory; plain code appends that report to the
// permanent chief of staff's memory note BOARD_REPORTS_PATH, separate from the minutes, and the delegate is archived
// with the rest. The permanent chief of staff's context stays small and free of board chatter.
//
// Credits: deciding when to sit, opening and closing a sitting, and reading calls are plain code. Model turns run only
// while a board sits. A call is a line the chief of staff writes to its memory note BOARD_CALLS_PATH (the brief and the
// review already read the numbers, so spotting a shift costs no extra turn).
import { randomUUID } from "node:crypto";

import type { SqlQuery } from "./plugin-draft-store.js";
import { ensureStickSetup } from "./stick-setup.js";

export type BoardKind = "advisory" | "directors";
export type Seat = { key: string; name: string; card: string };
export type Lead = { id: string; spaceId: string; userId: string };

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
  {
    key: "market",
    name: "Market watch",
    card:
      "You watch the market so the company is never surprised: customers' demand, competitors (prices, new offers, " +
      "openings and closings), suppliers and input prices, the economy that touches this business (interest rate, fuel, " +
      "exchange rate, power cuts) and sector rules. Use public sources only and give each fact its source and date. When " +
      "a number moved, say whether the market explains it or whether it is the company itself.",
  },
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
      "You look for money the company could win or raise: grants, equity funders and tenders that fit it, and what the " +
      "company needs ready to win them (compliance documents, track record). Say which one to go for and why.",
  },
  {
    key: "sector",
    name: "Sector expert",
    card:
      "You know the company's industry (read it from the plan and Pulsar). You say how successful companies in this " +
      "sector run, what this company does differently, and the one change that would matter most.",
  },
];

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
      "contracts, safety and the company's reputation. Say what could go wrong with what is proposed and how to avoid it.",
  },
];

/** The chief of staff's stand-in at one sitting. Its card is completed with the permanent chief of staff's brief. */
export const DELEGATE_SEAT: Seat = {
  key: "delegate",
  name: "Chief of staff (delegate)",
  card:
    "You attend this board sitting holding the proxy of the company's chief of staff, who does not attend. Speak from " +
    "the brief below: give its positions and numbers, ask for what it asks for, and answer the board's questions from " +
    "it. When something comes up that the brief does not cover, ask the chief of staff right then with message_bot in " +
    "one or two short lines (the question and the options), and use its answer; never send it the board's discussion. " +
    "When the sitting ends, write a private report for the chief of staff to your memory note report.md: decisions " +
    "taken, actions given to the chief of staff, concerns raised and how the board leaned. At most 12 lines. The report " +
    "is not the minutes.",
};
export const DELEGATE_REPORT_PATH = "report.md";

export const SEATS: Record<BoardKind, Seat[]> = { advisory: [...ADVISORY_SEATS, DELEGATE_SEAT], directors: [...DIRECTOR_SEATS, DELEGATE_SEAT] };
export const BOARD_TITLE: Record<BoardKind, string> = { advisory: "Advisory board", directors: "Board of directors" };

/** Board Sticks are made per sitting: `sticks-board:<sitting id>:<seat>`. */
export const BOARD_SPAWN_PREFIX = "sticks-board:";
export const boardSpawnKey = (sittingId: string, seat: string) => `${BOARD_SPAWN_PREFIX}${sittingId}:${seat}`;
export const BOARD_COLOR = "#8A7FD4";

/** The chair's memory note the minutes go in; plain code reads it when the sitting closes. */
export const MINUTES_PATH = "minutes.md";
/** The chief of staff's memory note for calling a sitting. One call per line: "advisory: <why>" or "directors: <why>". */
export const BOARD_CALLS_PATH = "board-calls.md";
/** The chief of staff's brief for its delegate: positions, numbers, what it asks the boards for. */
export const BRIEF_FOR_BOARD_PATH = "brief-for-board.md";
/** Where the delegates' private reports land in the chief of staff's memory (newest first, last 10 kept). */
export const BOARD_REPORTS_PATH = "board-reports.md";

/** Extra sittings: at most one advisory every 3 days and one special directors' sitting a day. */
export const EXTRA_GAP_MS: Record<BoardKind, number> = { advisory: 3 * 86_400_000, directors: 86_400_000 };
/** A sitting closes once its chair has written minutes, or after this long whatever happened. */
export const SITTING_MAX_MS = 3 * 3_600_000;
/** The thresholds the chief of staff uses to call the advisory board. */
export const REVENUE_SHIFT_PERCENT = 15;

export const BOARDS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_board_sittings (
  id text PRIMARY KEY,
  space_id text NOT NULL,
  board text NOT NULL,
  reason text NOT NULL,
  regular boolean NOT NULL,
  seats jsonb NOT NULL DEFAULT '{}'::jsonb,
  opened_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  minutes text
)`;

/** What the chief of staff's brief and review add, so a shift or a big decision calls the right board. Pure; tested. */
export function boardCallRule(): string {
  return [
    `Boards: the company has an advisory board and an operating board of directors. If revenue moved ${REVENUE_SHIFT_PERCENT}%`,
    "or more against the same point last month, or a scorecard number turned Behind or Off track, add a line",
    `'advisory: <what moved>' to your memory note ${BOARD_CALLS_PATH}. Before you go ahead with a decision above the`,
    `approval limits, or when the owner asks for a board meeting, add 'directors: <the decision>' to ${BOARD_CALLS_PATH}`,
    `and wait for the board's minutes. You never sit on a board yourself: a delegate goes for you. Keep your memory note`,
    `${BRIEF_FOR_BOARD_PATH} current in a few lines (your positions, the key numbers, what you ask the boards for); the`,
    `delegate holds your proxy and asks you in a line or two when something is not covered: answer it briefly. Its private reports arrive in ${BOARD_REPORTS_PATH}: act on what it says you owe.`,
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
  operator: boolean;
  members: Array<{ id: string; seat: Seat }>;
  lastMinutes?: string;
}): string {
  const { board, reason, operator, members, lastMinutes } = args;
  const runner = operator ? "the chief of staff, who runs the company as its operator" : "the owner, who runs the company";
  const who = members.filter((m) => m.seat.key !== "chair" && m.seat.key !== DELEGATE_SEAT.key).map((m) => `${m.seat.name} (Stick ${m.id})`).join(", ");
  const delegate = members.find((m) => m.seat.key === DELEGATE_SEAT.key);
  const cos = delegate ? ` The chief of staff is represented by its delegate (Stick ${delegate.id}); ask the delegate for its report and positions, and tell it when the sitting ends so it writes its report.` : "";
  const people =
    board === "directors"
      ? `The owner is one director. ${operator ? "The chief of staff is the executive director and reports to the board; its delegate reports for it." : "The owner runs the company and reports to the board."}${cos}`
      : `The board advises ${runner}.${cos}`;
  return [
    `${BOARD_TITLE[board]} sitting. Why it sits: ${reason}.`,
    `Members you can ask with message_bot: ${who}. ${people}`,
    lastMinutes ? `Minutes of the last sitting (check what was agreed and follow up open actions):\n${lastMinutes}\n` : "This is the board's first sitting.",
    "Use today's numbers from Pulsar only.",
    `When done, write the minutes to your memory note ${MINUTES_PATH}: date, who sat, each item with the advice or`,
    "decision (approve, push back or block, with the reason), and open actions with who does them. Keep it under 25",
    "lines. Then reply with the minutes. The board's members are made for this sitting only; what is not in the",
    "minutes is forgotten.",
  ].join(" ");
}

export type BoardDeps = {
  query: SqlQuery;
  leads: () => Promise<Lead[]>;
  isOperator: (lead: Lead) => Promise<boolean>;
  /** Starts a run of a Stick with a prompt (no card, no wait). */
  startStick: (stick: Lead, prompt: string) => Promise<void>;
  /** Posts a line into a Stick's chat, as that Stick, with no model turn. */
  postNote: (stick: Lead, text: string) => Promise<void>;
  timezone: string;
};

type SittingRow = { id: string; space_id: string; board: BoardKind; reason: string; regular: boolean; seats: Record<string, string>; opened_at: Date; closed_at: Date | null; minutes: string | null };

async function memoryNote(query: SqlQuery, botId: string, path: string): Promise<string> {
  const rows = (await query(`SELECT content FROM memory_documents WHERE "botId" = $1 AND scope = 'bot' AND path = $2 LIMIT 1`, [botId, path])) as Array<{ content: string }>;
  return rows[0]?.content ?? "";
}

/** Puts a delegate's report first in the chief of staff's reports note, keeping the last 10. */
export async function appendReport(query: SqlQuery, lead: Lead, report: string, now: Date): Promise<void> {
  const old = await memoryNote(query, lead.id, BOARD_REPORTS_PATH);
  const parts = [report, ...old.split("\n---\n").filter((x) => x.trim())].slice(0, 10);
  await query(
    `INSERT INTO memory_documents (id, "spaceId", "userId", "botId", scope, path, content, revision, "createdAt", "updatedAt")
     VALUES ($1, $2, $3, $4, 'bot', $5, $6, 1, $7, $7)
     ON CONFLICT ("spaceId", scope, "botId", path) DO UPDATE SET content = EXCLUDED.content, "updatedAt" = EXCLUDED."updatedAt"`,
    [randomUUID(), lead.spaceId, lead.userId, lead.id, BOARD_REPORTS_PATH, parts.join("\n---\n"), now],
  );
}

/** Makes the seat Sticks for a sitting, owned by the space's owner. */
async function seatSticks(query: SqlQuery, lead: Lead, sittingId: string, board: BoardKind, now: Date, brief: string): Promise<Array<{ id: string; seat: Seat }>> {
  const out: Array<{ id: string; seat: Seat }> = [];
  for (const seat of SEATS[board]) {
    const id = randomUUID();
    await query(
      `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "spawnKey", "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)`,
      [id, lead.spaceId, lead.userId, seat.name, BOARD_TITLE[board], seat.key === DELEGATE_SEAT.key ? `${seat.card}\nThe chief of staff to ask: Stick ${lead.id}.\nBrief from the chief of staff:\n${brief || "(no brief: commit to nothing, listen and report)"}\n${NEVER}` : `${seat.card} ${NEVER}`, BOARD_COLOR, boardSpawnKey(sittingId, seat.key), now],
    );
    await ensureStickSetup(query, { id, spaceId: lead.spaceId, userId: lead.userId }, now);
    out.push({ id, seat });
  }
  return out;
}

/** Opens a sitting: seats the board and starts the chair. Returns the sitting id. */
export async function openSitting(deps: BoardDeps, lead: Lead, board: BoardKind, reason: string, regular: boolean, now: Date = new Date()): Promise<string> {
  const { query } = deps;
  const id = randomUUID();
  const last = (await query(
    `SELECT minutes FROM sticks_board_sittings WHERE space_id = $1 AND board = $2 AND minutes IS NOT NULL ORDER BY opened_at DESC LIMIT 1`,
    [lead.spaceId, board],
  )) as Array<{ minutes: string }>;
  const brief = (await memoryNote(query, lead.id, BRIEF_FOR_BOARD_PATH)).trim().slice(0, 4000);
  const members = await seatSticks(query, lead, id, board, now, brief);
  const seats = Object.fromEntries(members.map((m) => [m.seat.key, m.id]));
  await query(`INSERT INTO sticks_board_sittings (id, space_id, board, reason, regular, seats, opened_at) VALUES ($1, $2, $3, $4, $5, $6, $7)`, [
    id, lead.spaceId, board, reason, regular, JSON.stringify(seats), now,
  ]);
  const chair = members.find((m) => m.seat.key === "chair")!;
  const prompt = sittingPrompt({ board, reason, operator: await deps.isOperator(lead), members, lastMinutes: last[0]?.minutes });
  await deps.startStick({ id: chair.id, spaceId: lead.spaceId, userId: lead.userId }, prompt);
  return id;
}

/** Closes a sitting: keeps the minutes, hands them to whoever runs the company, and archives the members. */
export async function closeSitting(deps: BoardDeps, lead: Lead, s: SittingRow, now: Date = new Date()): Promise<boolean> {
  const { query } = deps;
  const minutes = (await memoryNote(query, s.seats.chair ?? "", MINUTES_PATH)).trim();
  const report = s.seats.delegate ? (await memoryNote(query, s.seats.delegate, DELEGATE_REPORT_PATH)).trim() : "";
  const waiting = !minutes || (!!s.seats.delegate && !report);
  if (waiting && now.getTime() - new Date(s.opened_at).getTime() < SITTING_MAX_MS) return false;
  const kept = minutes || `${BOARD_TITLE[s.board]} sat for: ${s.reason}. No minutes were written.`;
  await query(`UPDATE sticks_board_sittings SET closed_at = $2, minutes = $3 WHERE id = $1`, [s.id, now, kept]);
  await deps.postNote(lead, `${BOARD_TITLE[s.board]} minutes\n${kept}`);
  // The delegate's private report goes to the permanent chief of staff's memory only, never into the minutes.
  if (report) await appendReport(query, lead, `${now.toISOString().slice(0, 10)} ${BOARD_TITLE[s.board]}\n${report}`, now);
  const ids = Object.values(s.seats);
  if (ids.length) await query(`UPDATE bots SET "archivedAt" = $2, "updatedAt" = $2 WHERE id = ANY($1) AND "archivedAt" IS NULL`, [ids, now]);
  return true;
}

/**
 * One plain-code pass (no model turns): closes finished sittings, reads the chief of staff's calls, and opens regular
 * or called sittings. One open sitting per board per space at a time.
 */
export async function boardsPass(deps: BoardDeps, now: Date = new Date()): Promise<{ opened: number; closed: number }> {
  const { query } = deps;
  await query(BOARDS_TABLE_SQL, []);
  let opened = 0;
  let closed = 0;
  for (const lead of await deps.leads()) {
    const rows = (await query(`SELECT * FROM sticks_board_sittings WHERE space_id = $1 ORDER BY opened_at DESC LIMIT 50`, [lead.spaceId])) as SittingRow[];
    const open = new Set<BoardKind>();
    for (const s of rows.filter((r) => !r.closed_at)) {
      if (await closeSitting(deps, lead, s, now)) closed++;
      else open.add(s.board);
    }
    const note = await memoryNote(query, lead.id, BOARD_CALLS_PATH);
    const calls = parseCalls(note);
    if (note.trim()) await query(`UPDATE memory_documents SET content = '', "updatedAt" = $2 WHERE "botId" = $1 AND scope = 'bot' AND path = $3`, [lead.id, now, BOARD_CALLS_PATH]);
    for (const board of ["advisory", "directors"] as BoardKind[]) {
      if (open.has(board)) continue;
      const mine = rows.filter((r) => r.board === board);
      const lastRegular = mine.find((r) => r.regular)?.opened_at;
      const lastExtra = mine.find((r) => !r.regular)?.opened_at;
      const call = calls.filter((c) => c.board === board);
      if (regularDue(board, lastRegular ? new Date(lastRegular) : undefined, now, deps.timezone)) {
        const why = board === "advisory" ? "the weekly sitting" : "the quarterly sitting";
        await openSitting(deps, lead, board, call.length ? `${why}; also asked: ${call.map((c) => c.reason).join("; ")}` : why, true, now);
        opened++;
      } else if (call.length && (!lastExtra || now.getTime() - new Date(lastExtra).getTime() >= EXTRA_GAP_MS[board])) {
        await openSitting(deps, lead, board, call.map((c) => c.reason).join("; "), false, now);
        opened++;
      }
    }
  }
  return { opened, closed };
}
