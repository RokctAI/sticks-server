// Answers come from the person's phone while a Stick uses their computer (agent queue item 490). "Use this computer"
// (owner-computer.ts) is the person's own computer, with their own sign-ins on it. So from the moment a Stick starts there,
// the sign-ins on it only read, here and in Pulsar (core pulsar/sign_in_holds.py): a yes, a change or a payment counts from
// another device. The person can still talk to their Sticks there, press Stop and sign out.
//
// - Which sign-in a session belongs to comes with Pulsar's token ("login"), and so does whether it only reads ("held").
//   Pulsar names every sign-in that is under it when the Stick starts; they are kept here (sticks_held_sign_in).
// - Stop, closing the app and an update end the Stick's work, and give nothing back by themselves: the Stick then asks in
//   its chat whether that computer may answer again, and a yes from another device settles it. For who is signed in on no
//   phone: sign out there and in again (Pulsar judges which new sign-in counts). When the Stick only looked and pressed nothing, nobody is asked.
// - A yes that is typed in a chat settles no card meanwhile: on which device words were typed can't be told afterwards.
import type { SqlQuery } from "./plugin-draft-store.js";
import type { ActionKind } from "./owner-computer.js";
import { PERSON_GATEWAY_PATH } from "./person-gateway.js";
import { sessionTokenFrom, sessionTokensFrom } from "./pulsar-session.js";

export const SIGN_IN_TABLES_SQL = [
  // login '' : Pulsar named none (one from before this).
  `CREATE TABLE IF NOT EXISTS sticks_session_sign_in (session_id text PRIMARY KEY, login text NOT NULL, created_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS sticks_held_sign_in (login text PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS sticks_computer_use (
  login text NOT NULL,
  bot_id text NOT NULL,
  org text NOT NULL,
  space_id text NOT NULL,
  user_id text NOT NULL,
  stick text NOT NULL,
  phone boolean NOT NULL DEFAULT true,
  pressed boolean NOT NULL DEFAULT false,
  started_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  tried_at timestamptz,
  run_id text,
  message_id text,
  PRIMARY KEY (login, bot_id)
)`,
  // Since when what a person typed counts as a yes again.
  `CREATE TABLE IF NOT EXISTS sticks_typed_since (user_id text PRIMARY KEY, since timestamptz NOT NULL DEFAULT now())`,
];
export const SWEEP_MS = 20_000;
/** How long a card that couldn't go up, or that is gone, waits for the next try. */
const AGAIN_MS = 10 * 60_000;
const STATUS = 423;
const CODE = "ANSWER_ON_YOUR_PHONE";
/** What a Stick does that can start something. A look, and moving the pointer, can't. */
const PRESSES = new Set<ActionKind>(["click", "double_click", "type", "key"]);

export const MAY_ANSWER = { id: "may_answer", label: "Yes, it may" } as const;
export const doneWords = (stick?: string) => `${stick ? `${stick} is` : "I'm"} done on your computer. May it answer for you again?`;
export const DONE_DETAIL = "Look at its screen first. Until you say yes, nothing that is pressed there counts.";
export const DONE_TASK = "You used your person's own computer and asked whether it may answer for them again. If they wrote about something else, do what they ask.";

/** The same words as Pulsar's (core sign_in_holds.words). Pure; tested. */
export const heldWords = (stick: string, using: boolean, phone: boolean): string =>
  using
    ? phone
      ? `${stick} is using your computer, so answer on your phone.`
      : `${stick} is using your computer, so nothing you press here counts. Press Stop, then sign out and sign in again.`
    : phone
      ? `${stick} used your computer. Say yes in ${stick}'s chat on your phone first.`
      : `${stick} used your computer. Sign out here and sign in again first.`;

// ---- what a sign-in that only reads may still do ------------------------------------------------------------------

/** Upstream's calls that only read, by their last word; nothing that shows a secret or hands out a way in. */
const READS = /^(?:list|listArchived|listSpace|listVersions|listForMentions|get|getById|getAccess|catalog|status|summary|breakdown|limits|messages|head|pins|subscribe|subscribeCalls|history|homeVersions|comments|all|available|effective|budget|events|query|range|upcoming|transcript|thread|threads|mailboxes|items|relations|activities|templates|me|health|bootstrap|releaseFreshness|checklist|voices|role|forRole|files|suggestions|screen|favicon|credentials|preview|pluginPreview|sourcePresets|providers|providerConfig)$/;
const NEVER = /^(?:vault|agentSecrets|botSecrets|credentialProviders|apiKeys|accessGrants|export|organizations\/vault|aiConsent)\//;
/** Talking to a Stick, stopping it, and having read it. */
const TALK = new Set(["threads/send", "threads/stop", "threads/stopHelper", "threads/markRead", "threads/markUnread"]);
/** Judged where they end up: the computer's own routes below (engine.ts), and Pulsar, which knows this sign-in too. */
const OWN = new Set(["/internal/owner-computer/allow", "/internal/owner-computer/revoke", "/internal/owner-computer/result", "/api/auth/sign-out", "/internal/stick-looks/seen", PERSON_GATEWAY_PATH]);

/** Whether a sign-in that only reads may make this request. Pure; tested. */
export function heldMayDo(method: string, pathname: string): boolean {
  if (pathname.startsWith("/rpc/")) {
    const call = pathname.slice("/rpc/".length).replace(/\/+$/, "");
    return TALK.has(call) || (!NEVER.test(call) && READS.test(call.slice(call.lastIndexOf("/") + 1)));
  }
  return method === "GET" || method === "HEAD" || method === "OPTIONS" || OWN.has(pathname);
}

const no = (rpc: boolean, status: number, code: string, message: string) =>
  new Response(JSON.stringify(rpc ? { json: { defined: false, code, status, message } } : { error: message, code }), { status, headers: { "content-type": "application/json" } });

/** Told when a sign-in that only reads asked for more, so a card that got lost comes up again (engine.ts). */
export const heldRefused: { told?: (login: string) => void } = {};

/** For the front door: the answer to a request that a sign-in may not make, else undefined. Every session it presents is looked at. */
export async function heldAnswer(query: SqlQuery, request: Request): Promise<Response | undefined> {
  const { pathname } = new URL(request.url);
  if (heldMayDo(request.method, pathname)) return undefined;
  const rpc = pathname.startsWith("/rpc/");
  for (const raw of sessionTokensFrom(request.headers)) {
    const rows = (await query(
      `SELECT i.login, h.login AS held, (SELECT u.login FROM sticks_computer_use u WHERE u.user_id = s."userId" LIMIT 1) AS theirs
         FROM session s LEFT JOIN sticks_session_sign_in i ON i.session_id = s.id LEFT JOIN sticks_held_sign_in h ON h.login = i.login
        WHERE s.token = $1`,
      [raw],
    )) as Array<{ login: string | null; held: string | null; theirs: string | null }>;
    const row = rows[0];
    if (row?.held) {
      heldRefused.told?.(row.held);
      return no(rpc, STATUS, CODE, await wordsFor(query, row.held));
    }
    // A session from before its sign-in was known, of somebody whose computer a Stick uses: signing in afresh names it.
    if (row && !row.login && row.theirs) return no(rpc, 401, "UNAUTHORIZED", "Sign in again");
  }
  return undefined;
}

async function wordsFor(query: SqlQuery, login: string): Promise<string> {
  // Another sign-in of the same person (their browser) is under it too; its use stands under the one that let the Stick in.
  const rows = (await query(
    `SELECT u.stick, u.phone, u.ended_at IS NULL AS using FROM sticks_computer_use u
      WHERE u.login = $1 OR u.user_id IN (SELECT s."userId" FROM session s JOIN sticks_session_sign_in i ON i.session_id = s.id WHERE i.login = $1)
      ORDER BY (u.login = $1) DESC, u.started_at DESC LIMIT 1`,
    [login],
  )) as Array<{ stick: string; phone: boolean; using: boolean }>;
  return heldWords(rows[0]?.stick || "A Stick", rows[0]?.using ?? false, rows[0]?.phone ?? true);
}

/** What the website shows above its pages on a computer whose sign-in only reads (GET /internal/home), else undefined. */
export async function elsewhereWords(query: SqlQuery, headers: Headers): Promise<string | undefined> {
  const raw = sessionTokenFrom(headers);
  const rows = (raw
    ? await query(`SELECT h.login FROM session s JOIN sticks_session_sign_in i ON i.session_id = s.id JOIN sticks_held_sign_in h ON h.login = i.login WHERE s.token = $1`, [raw])
    : []) as Array<{ login: string }>;
  return rows[0] && wordsFor(query, rows[0].login);
}

/** What a verified token's body says of the sign-in. Call it only with an envelope whose signature was checked. */
export function signInOf(envelope: unknown): { login: string; held: boolean } {
  const body = (envelope as { body?: { login?: unknown; held?: unknown } } | null)?.body;
  const login = typeof body?.login === "string" && /^[\w-]{1,80}$/.test(body.login) ? body.login : "";
  return { login, held: login !== "" && body?.held === true };
}

/** Keeps which sign-in a new session belongs to (pulsar-front.ts). */
export async function noteSignIn(query: SqlQuery, sessionId: string, s: { login: string; held: boolean }): Promise<void> {
  await query(`INSERT INTO sticks_session_sign_in (session_id, login) VALUES ($1, $2) ON CONFLICT (session_id) DO NOTHING`, [sessionId, s.login]);
  if (s.held) await query(`INSERT INTO sticks_held_sign_in (login) VALUES ($1) ON CONFLICT (login) DO NOTHING`, [s.login]);
}

export async function ensureSignInTables(query: SqlQuery): Promise<void> {
  for (const ddl of SIGN_IN_TABLES_SQL) await query(ddl, []);
}

// ---- a Stick's use of a computer ----------------------------------------------------------------------------------

type Use = {
  login: string; bot_id: string; org: string; space_id: string; user_id: string; stick: string; pressed: boolean;
  ended_at: Date | null; tried_at: Date | null; run_id: string | null; message_id: string | null;
};
type Posted = { runId: string; messageId: string };
export type Started = { login: string } | { status: 401 | 423 | 503; error: string };

export type HeldDeps = {
  query: SqlQuery;
  /** One call to the Pulsar of this business (/sign-ins/...); throws when it can't be reached. */
  pulsar: (org: string, path: string, body: Record<string, unknown>) => Promise<Record<string, unknown>>;
  /** Whether this Stick works on the computer of this sign-in now (owner-computer.ts). */
  live: (botId: string, login: string) => boolean;
  /** Puts the card in the Stick's own chat; in another Stick's when that one is gone. */
  postAsk: (to: { id: string; spaceId: string; userId: string }, stick: string) => Promise<Posted | undefined>;
  closeAsk: (a: Posted & { answer: string }) => Promise<void>;
  /** Whether the card still waits for an answer. */
  waits: (runId: string) => Promise<boolean>;
  log: (msg: string, error: unknown) => void;
};
const NOT_NOW = "I can't work on your computer right now. Try again in a few minutes.";

export class HeldSignIns {
  constructor(private readonly d: HeldDeps) {}

  /** A Stick is let in from this session. Its sign-ins only read before the Stick can do anything; when that fails it isn't let in. */
  async start(rawSession: string, bot: { id: string; org: string; spaceId: string; name: string }, userId: string): Promise<Started> {
    const { query } = this.d;
    const [row] = (await query(
      `SELECT i.login, h.login AS held FROM session s JOIN sticks_session_sign_in i ON i.session_id = s.id
         LEFT JOIN sticks_held_sign_in h ON h.login = i.login WHERE s.token = $1`,
      [rawSession],
    )) as Array<{ login: string; held: string | null }>;
    if (!row) return { status: 401, error: "Sign in again" };
    const { login, held } = row;
    if (!login) return { status: 503, error: NOT_NOW };
    if (held) {
      if (this.d.live(bot.id, login)) return { login };
      heldRefused.told?.(login);
      return { status: STATUS, error: await wordsFor(query, login) };
    }
    let said: Record<string, unknown>;
    try {
      said = await this.d.pulsar(bot.org, "/sign-ins/hold", { login, stick: bot.name });
    } catch (error) {
      this.d.log("a computer's sign-ins could not be held", error);
      return { status: 503, error: NOT_NOW };
    }
    if (said.ok !== true) return said.reason === "unknown_sign_in" ? { status: 401, error: "Sign in again" } : { status: 503, error: NOT_NOW };
    const logins = [...new Set([login, ...(Array.isArray(said.logins) ? said.logins.map(String) : [])])];
    await query(`INSERT INTO sticks_held_sign_in (login) SELECT unnest($1::text[]) ON CONFLICT (login) DO NOTHING`, [logins]);
    await query(
      `INSERT INTO sticks_computer_use (login, bot_id, org, space_id, user_id, stick, phone) VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (login, bot_id) DO UPDATE SET phone = EXCLUDED.phone, ended_at = NULL, tried_at = NULL, started_at = now()`,
      [login, bot.id, bot.org, bot.spaceId, userId, bot.name, said.phone !== false],
    );
    return { login };
  }

  /** Before the Stick's step goes to the computer. */
  async acts(botId: string, login: string, kind: unknown): Promise<void> {
    if (PRESSES.has(kind as ActionKind)) await this.d.query(`UPDATE sticks_computer_use SET pressed = true WHERE bot_id = $1 AND login = $2 AND NOT pressed`, [botId, login]);
  }

  private busy: Promise<void> | undefined;
  /** Ends what is over and asks. One at a time; also after a restart, where no Stick works on a computer any more. */
  look(now: Date = new Date()): Promise<void> {
    return (this.busy ??= this.pass(now).finally(() => (this.busy = undefined)));
  }

  private async pass(now: Date): Promise<void> {
    for (const u of await this.uses()) {
      if (this.d.live(u.bot_id, u.login)) continue;
      if (u.ended_at && u.tried_at && now.getTime() - new Date(u.tried_at).getTime() < AGAIN_MS) continue;
      await this.over(u, now).catch((error) => this.d.log("the end of a Stick's work on a computer isn't settled yet", error));
    }
    await this.d.query(`DELETE FROM sticks_session_sign_in i WHERE created_at < now() - interval '1 day' AND NOT EXISTS (SELECT 1 FROM session s WHERE s.id = i.session_id)`, []);
    // One that nobody is signed in with here any more: Pulsar says it again when it comes back.
    await this.d.query(
      `DELETE FROM sticks_held_sign_in h WHERE created_at < now() - interval '1 day' AND NOT EXISTS (SELECT 1 FROM sticks_session_sign_in i WHERE i.login = h.login)
         AND NOT EXISTS (SELECT 1 FROM sticks_computer_use u WHERE u.login = h.login)`,
      [],
    );
  }

  private uses = async (where = "true", args: unknown[] = []) => (await this.d.query(`SELECT * FROM sticks_computer_use WHERE ${where} ORDER BY started_at`, args)) as Use[];

  private async over(u: Use, now: Date): Promise<void> {
    const { query } = this.d;
    const key = [u.login, u.bot_id];
    const mine = `login = $1 AND bot_id = $2`;
    if (!u.ended_at) {
      if (!(await this.othersWork(u))) await this.d.pulsar(u.org, "/sign-ins/stopped", { login: u.login });
      await query(`UPDATE sticks_computer_use SET ended_at = $3 WHERE ${mine}`, [...key, now]);
    }
    if (!u.pressed) {
      if ((await this.uses(`login = $1 AND bot_id <> $2`, key)).length === 0) await this.free(u);
      else await query(`DELETE FROM sticks_computer_use WHERE ${mine}`, key);
      return;
    }
    await query(`UPDATE sticks_computer_use SET tried_at = $3 WHERE ${mine}`, [...key, now]);
    if (u.run_id && (await this.d.waits(u.run_id))) return;
    const posted = await this.d.postAsk({ id: u.bot_id, spaceId: u.space_id, userId: u.user_id }, u.stick);
    if (posted) await query(`UPDATE sticks_computer_use SET run_id = $3, message_id = $4 WHERE ${mine}`, [...key, posted.runId, posted.messageId]);
  }

  private async othersWork(u: Use): Promise<boolean> {
    return (await this.uses(`login = $1 AND bot_id <> $2`, [u.login, u.bot_id])).some((o) => this.d.live(o.bot_id, o.login));
  }

  /** That sign-in counts again, and those that were under it with it. */
  private async free(u: Use): Promise<void> {
    const said = await this.d.pulsar(u.org, "/sign-ins/end", { login: u.login });
    if (said.ok !== true) throw new Error(`not settled: ${String(said.reason)}`);
    const logins = [u.login, ...(Array.isArray(said.logins) ? said.logins.map(String) : [])];
    await this.d.query(`DELETE FROM sticks_held_sign_in WHERE login = ANY($1::text[])`, [logins]);
    await this.d.query(
      `WITH over AS (DELETE FROM sticks_computer_use WHERE login = $1 RETURNING user_id)
       INSERT INTO sticks_typed_since (user_id, since) SELECT DISTINCT user_id, now() FROM over ON CONFLICT (user_id) DO UPDATE SET since = EXCLUDED.since`,
      [u.login],
    );
  }

  /** Takes the card's button (an askAnswerHooks hook). False for any other card. Only the person whose computer it is, and only the button. */
  async answer(input: { spaceId: string; runId: string; messageId: string; answeredByUserId: string; answer: string }): Promise<boolean> {
    const [u] = await this.uses(`run_id = $1 AND message_id = $2`, [input.runId, input.messageId]);
    if (!u) return false;
    if (u.space_id !== input.spaceId || u.user_id !== input.answeredByUserId || input.answer.trim() !== MAY_ANSWER.id) return true;
    const others = await this.uses(`login = $1 AND bot_id <> $2`, [u.login, u.bot_id]);
    if ([u, ...others].some((o) => this.d.live(o.bot_id, o.login))) return true; // a Stick is at work there again
    await this.free(u);
    for (const o of [u, ...others]) if (o.run_id && o.message_id) await this.d.closeAsk({ runId: o.run_id, messageId: o.message_id, answer: MAY_ANSWER.label });
    return true;
  }

  /** Whether this run's card takes a press only (pressOnlyCards, patch 0160): its person has a sign-in that only reads. */
  async pressOnly(runId: string): Promise<boolean> {
    const [r] = (await this.d.query(`SELECT "userId" AS uid FROM runs WHERE id = $1`, [runId])) as Array<{ uid: string }>;
    return r !== undefined && (await this.holds(r.uid));
  }

  /** For a yes that is read in the chat afterwards (day-limit.ts, open-cards.ts). */
  async typedCounts(userId: string): Promise<Date | "never" | undefined> {
    if (await this.holds(userId)) return "never";
    const [row] = (await this.d.query(`SELECT since FROM sticks_typed_since WHERE user_id = $1`, [userId])) as Array<{ since: Date }>;
    return row && new Date(row.since);
  }

  /** Whether this person has a sign-in that only reads. */
  async holds(userId: string): Promise<boolean> {
    return (
      (await this.d.query(
        `SELECT 1 FROM sticks_computer_use WHERE user_id = $1
         UNION ALL SELECT 1 FROM session s JOIN sticks_session_sign_in i ON i.session_id = s.id JOIN sticks_held_sign_in h ON h.login = i.login WHERE s."userId" = $1 LIMIT 1`,
        [userId],
      )) as unknown[]
    ).length > 0;
  }

  /** Somebody asks for more from there: a card that is gone comes up again now, not at the next round. */
  again(login: string): void {
    void this.d
      .query(`UPDATE sticks_computer_use SET tried_at = NULL WHERE login = $1 AND tried_at < now() - interval '1 minute'`, [login])
      .then(() => this.look())
      .catch((error) => this.d.log("a card for a computer could not go up again", error));
  }

  /** The person left the business, or their account is gone: nobody is asked any more. */
  async forget(userId: string): Promise<void> {
    for (const u of await this.uses(`user_id = $1`, [userId])) {
      await this.d.pulsar(u.org, "/sign-ins/stopped", { login: u.login }).catch((error) => this.d.log("Pulsar wasn't told that a computer's work is over", error));
      await this.d.query(`DELETE FROM sticks_computer_use WHERE login = $1 AND bot_id = $2`, [u.login, u.bot_id]);
    }
    await this.d.query(`DELETE FROM sticks_typed_since WHERE user_id = $1`, [userId]);
  }
}
