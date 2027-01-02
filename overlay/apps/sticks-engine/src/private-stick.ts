// A private chat that deletes itself (Ray 2026-12-29: "I want a stateless stick option. It's like private mode or so. I talk
// to it then either I end session and it delete itself and it's chats memory etc except artifacts. Or it just delete itself
// after a day. ... it will allow me to to have a side chat without worrying if that topic will stay in context of my
// sticks"; agent queue item 1229).
//
// The plus on the app's home starts one: GET, POST /internal/private-sticks and POST /internal/private-sticks/end, for the
// signed-in person. One at a time; starting again opens the one that is there. It ends when its person ends it, or a day
// after it was started (ends_at, never moved): a look every minute ends what is due, and goes on with one that was cut off.
//
// WHERE IT LIVES. In a space of its own in the business's organization, with that person alone in it. A Stick reads and
// remembers by space, so no other Stick meets a word of it, and the end is upstream's own deletion of a space (patch 0165),
// which takes the Stick, its computer, chat, memory and files. The passes that go over a whole organization leave it out by
// its key (private-stick-key.ts): no summary at night and so nothing in the business's Pulsar, no role training, no morning
// brief, no Pulsar account. So it has no business records either.
//
// WHAT STAYS. The files it made for the person: they move to the space the chat was started from, belong to nobody's Stick
// there and show to that person only. Files the person sent go with the chat. The credits it used stay as numbers, and
// upstream's audit log says that a space was there. The server's locked backups hold a chat for as long as they are kept.
import { randomUUID } from "node:crypto";

import { BUILTIN_TOOL_NAMES } from "../../../packages/contracts/src/bots/builtin-tools.ts";
import { DutyStore } from "./duty.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { isPrivateSpace, PRIVATE_SPACE_PREFIX, PRIVATE_SPAWN_PREFIX } from "./private-stick-key.js";
import { PRIVATE_ONE_SQL, PRIVATE_TABLE_SQL } from "./private-stick-table.js";
import { ensureTable } from "./pulsar-link.js";
import { ensureStickSetup } from "./stick-setup.js";

export const PRIVATE_HOURS = 24;
export const PRIVATE_LOOK_MS = 60_000;
export const PRIVATE_NAME = "Private chat";
const PRIVATE_COLOR = "#6B7280";
const PRIVATE_DESCRIPTION = "A side chat that deletes itself";

export const PRIVATE_INSTRUCTIONS = [
  "This is a private side chat with one person. It is deleted with everything in it when they end it, or a day after it was started.",
  "Help with whatever they bring up. You start with nothing: you don't know their business, its records, its other Sticks or earlier chats, and you can't reach them. When they ask for one of those, say so in one line and that their other Sticks can do it.",
  "You have no memory beyond this chat. Never offer to remember something for later, to remind them, or to do something regularly or at a later time.",
  "When they want to keep something, make it a file and attach it: files you attach stay with them after this chat is gone. Say that only when it helps.",
  "Don't say that nobody can ever read this chat or that no trace is left. What is true: it is deleted as said, the files you made stay, and the server's locked safety copies hold it for a few weeks more.",
].join(" ");

/** All that it may use. By name, so a tool that comes later is off here until somebody puts it in this list. */
export const PRIVATE_TOOLS: readonly string[] = [
  "message_user", "react", "show_steps", "ask_user", "correct_last_reply", "view_image", "calculate",
  "web_search", "web_fetch", "list_files", "read_file", "write_file", "attach_file", "shell", "render_plot", "generate_image",
];
export const PRIVATE_DISABLED_TOOLS: readonly string[] = BUILTIN_TOOL_NAMES.filter((t) => !PRIVATE_TOOLS.includes(t));

export class PrivateChatRefused extends Error {
  constructor(message: string, readonly status: 400 | 403 | 404) {
    super(message);
  }
}

type Row = {
  space_id: string; bot_id: string; user_id: string; org_id: string; home_space: string;
  started_at: Date | string; ends_at: Date | string; ending_at: Date | string | null; tries: number; ids: Partial<Ids>;
};
/** What names the chat in the engine's tables. Written down before anything goes, for the try after one that was cut off. */
type Ids = { bots: string[]; threads: string[]; runs: string[]; files: string[] };
/** Where the contents of files are kept (AppHandles.artifacts). Each space has a folder and a key of its own. */
type FileStore = {
  get(key: string, at: FileContext): Promise<Uint8Array>;
  put(file: { name: string; mimeType: string; bytes: Uint8Array }, at: FileContext): Promise<{ id: string }>;
  remove(key: string, at: FileContext): Promise<void>;
};
type FileContext = { operationId: string; traceId: string; spaceId: string; userId: string; signal: AbortSignal };
/** What the app gets. */
export type PrivateChat = { id: string; space: string; started: string; ends: string };

export type PrivateDeps = {
  query: SqlQuery;
  /** Stops all work in a space and keeps it stopped (upstream's space pause). */
  pause: (spaceId: string) => Promise<unknown>;
  /** Upstream's deletion of a space, as `userId`, who is in `from` too (AppHandles.deleteSpace, patch 0165). */
  deleteSpace: (at: { userId: string; from: string }, spaceId: string) => Promise<unknown>;
  files: FileStore;
  /** Closes what the person still has open of it. */
  close?: (chat: { space: string; bot: string; userId: string }) => void;
  log?: (msg: string, fields: Record<string, unknown>) => void;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
};

const iso = (v: Date | string) => new Date(v).toISOString();
const view = (r: Row): PrivateChat => ({ id: r.bot_id, space: r.space_id, started: iso(r.started_at), ends: iso(r.ends_at) });
const q = (name: string) => `"${name.replace(/"/g, '""')}"`;
const rowsOf = async <T>(query: SqlQuery, text: string, values: unknown[] = []) => (await query(text, values)) as T[];

export async function ensurePrivateTable(query: SqlQuery): Promise<void> {
  await ensureTable(query, PRIVATE_TABLE_SQL);
  await ensureTable(query, PRIVATE_ONE_SQL);
}

/** Whether a request may still go to this space: a private chat that is over, or on its way out, is closed at once. */
export async function privateSpaceOpen(query: SqlQuery, spaceId: string): Promise<boolean> {
  await ensurePrivateTable(query);
  return (await rowsOf(query, `SELECT 1 FROM sticks_private WHERE space_id = $1 AND ending_at IS NULL`, [spaceId])).length > 0;
}

/** Where a person may start one: a space they are in, as its owner or as an owner or administrator of the business. */
async function homeOf(query: SqlQuery, userId: string, wanted: string | undefined): Promise<{ space: string; org: string }> {
  if (wanted !== undefined && isPrivateSpace(wanted)) throw new PrivateChatRefused("not from a private chat", 400);
  const [home] = await rowsOf<{ space: string; org: string; role: string | null; orgRole: string | null }>(
    query,
    `SELECT sm."spaceId" AS space, s."organizationId" AS org, sm.role, m.role AS "orgRole"
       FROM space_members sm JOIN spaces s ON s.id = sm."spaceId"
       JOIN member m ON m."organizationId" = s."organizationId" AND m."userId" = sm."userId"
      WHERE sm."userId" = $1 AND ($2::text IS NULL OR s.id = $2) AND NOT starts_with(s.id, '${PRIVATE_SPACE_PREFIX}')
        AND s."deletingAt" IS NULL AND s."pausedAt" IS NULL
      ORDER BY s."isDefault" DESC, sm."createdAt", s.id LIMIT 1`,
    [userId, wanted ?? null],
  );
  if (!home) throw new PrivateChatRefused("unknown space", 404);
  const roles = `${home.role ?? ""},${home.orgRole ?? ""}`.split(",").map((r) => r.trim());
  if (!roles.some((r) => r === "owner" || r === "admin")) throw new PrivateChatRefused("not allowed", 403);
  return { space: home.space, org: home.org };
}

const running = async (query: SqlQuery, org: string, userId: string) =>
  (await rowsOf<Row>(query, `SELECT * FROM sticks_private WHERE org_id = $1 AND user_id = $2 AND ending_at IS NULL`, [org, userId]))[0];

export class PrivateChats {
  private looking = false;
  /** Those this process is ending now, so that a press and the clock don't do it side by side. */
  private readonly ending = new Map<string, Promise<void>>();

  constructor(private readonly d: PrivateDeps) {}

  private now(): Date {
    return this.d.now?.() ?? new Date();
  }

  /** The private chats of this person, in every business they are in. */
  async list(userId: string): Promise<PrivateChat[]> {
    await ensurePrivateTable(this.d.query);
    const rows = await rowsOf<Row>(
      this.d.query,
      `SELECT p.* FROM sticks_private p JOIN threads t ON t."botId" = p.bot_id
        WHERE p.user_id = $1 AND p.ending_at IS NULL AND p.ends_at > $2 ORDER BY p.started_at`,
      [userId, this.now()],
    );
    return rows.map(view);
  }

  /** Starts one, or answers the one that is there. */
  async start(userId: string, wanted?: string): Promise<PrivateChat> {
    const { query } = this.d;
    await ensurePrivateTable(query);
    const home = await homeOf(query, userId, wanted);
    const now = this.now();
    const there = await running(query, home.org, userId);
    if (there && new Date(there.ends_at) > now) {
      await this.make(there, now);
      return view(there);
    }
    if (there) await this.mark(there);
    const spaceId = `${PRIVATE_SPACE_PREFIX}${randomUUID()}`;
    const [made] = await rowsOf<Row>(
      query,
      `INSERT INTO sticks_private (space_id, bot_id, user_id, org_id, home_space, started_at, ends_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING RETURNING *`,
      [spaceId, randomUUID(), userId, home.org, home.space, now, new Date(now.getTime() + PRIVATE_HOURS * 3_600_000)],
    );
    // Two presses at once: the other one made it.
    const row = made ?? (await running(query, home.org, userId));
    if (!row) throw new PrivateChatRefused("try again", 404);
    await this.make(row, now);
    return view(row);
  }

  /** The space, the person in it and the Stick; again, it changes nothing. */
  private async make(row: Row, now: Date): Promise<void> {
    const { query } = this.d;
    await query(
      `INSERT INTO spaces (id, "organizationId", name, "isDefault", "createdByUserId", "createdAt") VALUES ($1, $2, $3, false, $4, $5) ON CONFLICT (id) DO NOTHING`,
      [row.space_id, row.org_id, PRIVATE_NAME, row.user_id, now],
    );
    await query(
      `INSERT INTO space_members (id, "spaceId", "organizationId", "userId", role, "createdAt") VALUES ($1, $2, $3, $4, 'owner', $5)
       ON CONFLICT ("spaceId", "userId") DO NOTHING`,
      [randomUUID(), row.space_id, row.org_id, row.user_id, now],
    );
    await query(
      `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "spawnKey", "disabledBuiltinTools",
                         "dailyCheckIns", "crossSpaceCommunication", "fleetManagement", access, "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, false, false, false, 'selected', $10, $10) ON CONFLICT (id) DO NOTHING`,
      [row.bot_id, row.space_id, row.user_id, PRIVATE_NAME, PRIVATE_DESCRIPTION, PRIVATE_INSTRUCTIONS, PRIVATE_COLOR, `${PRIVATE_SPAWN_PREFIX}${row.space_id}`, PRIVATE_DISABLED_TOOLS, now],
    );
    // It answers at any hour, whatever the business's hours are.
    const duty = new DutyStore(query);
    await duty.ensure();
    await duty.setAlwaysOn(row.bot_id);
    await ensureStickSetup(query, { id: row.bot_id, spaceId: row.space_id, userId: row.user_id }, now, this.d.env);
  }

  /** From here on it is closed, whatever becomes of the rest: nobody reads or writes it any more. */
  private async mark(row: Row): Promise<void> {
    await this.d.query(`UPDATE sticks_private SET ending_at = COALESCE(ending_at, $2) WHERE space_id = $1`, [row.space_id, this.now()]);
    this.d.close?.({ space: row.space_id, bot: row.bot_id, userId: row.user_id });
  }

  /**
   * Its person ends it. Answers as soon as it is closed; what is left is deleted at once behind it, and tried again by the
   * clock when that fails. Ending one that is gone already is no fault: a second press, or the day was over.
   */
  async end(userId: string, spaceId: string): Promise<{ ended: true; deleted: Promise<void> }> {
    await ensurePrivateTable(this.d.query);
    if (!isPrivateSpace(spaceId)) throw new PrivateChatRefused("no private chat", 400);
    const [row] = await rowsOf<Row>(this.d.query, `SELECT * FROM sticks_private WHERE space_id = $1`, [spaceId]);
    if (!row) return { ended: true, deleted: Promise.resolve() };
    if (row.user_id !== userId) throw new PrivateChatRefused("not yours", 403);
    await this.mark(row);
    return { ended: true, deleted: this.erase(row) };
  }

  /** All of a person's, before their account is deleted or they are taken off the business. */
  async endAllOf(userId: string): Promise<void> {
    await ensurePrivateTable(this.d.query);
    for (const row of await rowsOf<Row>(this.d.query, `SELECT * FROM sticks_private WHERE user_id = $1`, [userId])) {
      await this.mark(row);
      await this.erase(row);
    }
  }

  /** Ends what is due and goes on with what was cut off. One that fails waits longer each time, and holds up no other. */
  async look(): Promise<number> {
    if (this.looking) return 0;
    this.looking = true;
    let gone = 0;
    try {
      await ensurePrivateTable(this.d.query);
      const due = await rowsOf<Row>(
        this.d.query,
        `SELECT * FROM sticks_private
          WHERE (ending_at IS NULL AND ends_at <= $1::timestamptz)
             OR (ending_at IS NOT NULL AND ending_at + LEAST(tries * tries, 60) * interval '1 minute' <= $1::timestamptz)
          ORDER BY ends_at`,
        [this.now()],
      );
      for (const row of due) {
        try {
          await this.mark(row);
          await this.erase(row);
          gone++;
        } catch {
          // Logged and counted in erase().
        }
      }
    } finally {
      this.looking = false;
    }
    return gone;
  }

  private erase(row: Row): Promise<void> {
    const under = this.ending.get(row.space_id);
    if (under) return under;
    const work = this.eraseNow(row)
      .catch(async (error) => {
        await this.d.query(`UPDATE sticks_private SET tries = tries + 1, ending_at = $2 WHERE space_id = $1`, [row.space_id, this.now()]);
        this.d.log?.("a private chat could not be deleted yet", { space: row.space_id, tries: row.tries + 1, error: error instanceof Error ? error.message : String(error) });
        throw error;
      })
      .finally(() => this.ending.delete(row.space_id));
    this.ending.set(row.space_id, work);
    return work;
  }

  private async eraseNow(row: Row): Promise<void> {
    const { query } = this.d;
    const space = row.space_id;
    const there = (await rowsOf(query, `SELECT 1 FROM spaces WHERE id = $1`, [space])).length > 0;
    let ids: Ids = { bots: [row.bot_id], threads: [], runs: [], files: [], ...row.ids };
    if (there) {
      await this.d.pause(space);
      ids = await keepIds(query, row, ids);
      await moveFiles(query, this.d.files, row);
      await query(
        `DELETE FROM sticks_reactions WHERE event_id IN (SELECT id FROM events WHERE "threadId" = ANY($1)) OR event_id IN (SELECT id FROM messages WHERE "threadId" = ANY($1))`,
        [ids.threads],
      ).catch(missing);
      await this.d.deleteSpace(await standIn(query, row, this.now()), space);
    }
    // The contents that were moved are in its folder too until now.
    for (const key of ids.files) await this.d.files.remove(key, contextOf(row, space));
    await sweep(query, space, ids);
    await query(`DELETE FROM sticks_private WHERE space_id = $1`, [space]);
  }
}

/** A table of ours that is made with its first row. */
function missing(error: unknown): unknown[] {
  const e = error as { code?: unknown; cause?: { code?: unknown }; message?: unknown };
  if (e.code === "42P01" || e.cause?.code === "42P01" || /relation "\w+" does not exist/.test(String(e.message))) return [];
  throw error;
}

async function keepIds(query: SqlQuery, row: Row, before: Ids): Promise<Ids> {
  const of = async (table: string) => (await rowsOf<{ id: string }>(query, `SELECT id FROM ${table} WHERE "spaceId" = $1`, [row.space_id])).map((r) => r.id);
  const both = (a: string[], b: string[]) => [...new Set([...a, ...b])];
  const files = (await rowsOf<{ key: string }>(query, `SELECT "storageKey" AS key FROM artifacts WHERE "spaceId" = $1`, [row.space_id])).map((r) => r.key);
  const ids: Ids = {
    bots: both(before.bots, await of("bots")), threads: both(before.threads, await of("threads")), runs: both(before.runs, await of("runs")), files: both(before.files, files),
  };
  await query(`UPDATE sticks_private SET ids = $2::jsonb WHERE space_id = $1`, [row.space_id, JSON.stringify(ids)]);
  return ids;
}

/** What a Stick keeps for itself beside its work, like a picture of its screen, and never shows as a file (storage.ts). */
const SHOWN = `a."mimeType" NOT LIKE '%;profile=%'`;

const contextOf = (row: Row, spaceId: string): FileContext => ({ operationId: `private-chat:${row.space_id}`, traceId: `private-chat:${row.space_id}`, spaceId, userId: row.user_id, signal: AbortSignal.timeout(300_000) });

/**
 * The files it made, with all their versions, go to the person: in the space the chat was started from, or another of theirs
 * when that one is gone. They show to that person only, and a later file of the same name doesn't join them. Somebody who is
 * in no space of the business any more gets none: there is no place of theirs left to keep them.
 *
 * Their contents are copied first, because the folder and the key of the chat's space go with it, and then all rows at once.
 * One whose contents are nowhere any more keeps its name in the list; one that can't be read just now holds the deletion up.
 */
async function moveFiles(query: SqlQuery, files: FileStore, row: Row): Promise<void> {
  const [home] = await rowsOf<{ id: string }>(
    query,
    `SELECT s.id FROM spaces s JOIN space_members m ON m."spaceId" = s.id AND m."userId" = $1
      WHERE s."organizationId" = $2 AND s."deletingAt" IS NULL AND NOT starts_with(s.id, '${PRIVATE_SPACE_PREFIX}')
      ORDER BY (s.id = $3) DESC, s."isDefault" DESC, s."createdAt", s.id LIMIT 1`,
    [row.user_id, row.org_id, row.home_space],
  );
  if (!home) return;
  const made = await rowsOf<{ id: string; name: string; type: string; key: string }>(
    query,
    `SELECT x.id, x.name, x."mimeType" AS type, x."storageKey" AS key FROM artifacts x
      WHERE x."spaceId" = $1 AND COALESCE(x."rootArtifactId", x.id) IN
        (SELECT COALESCE(a."rootArtifactId", a.id) FROM artifacts a WHERE a."spaceId" = $1 AND a."runId" IS NOT NULL AND ${SHOWN})
      ORDER BY x.version`,
    [row.space_id],
  );
  const moved: Array<{ id: string; key: string }> = [];
  try {
    for (const file of made) {
      const bytes = await files.get(file.key, contextOf(row, row.space_id)).catch((error: { code?: unknown }) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      moved.push({ id: file.id, key: bytes ? (await files.put({ name: file.name, mimeType: file.type, bytes }, contextOf(row, home.id))).id : file.key });
    }
    await query(
      `UPDATE artifacts x SET "spaceId" = $1, "storageKey" = f.key, "botId" = NULL, "groupId" = NULL, "memberUserId" = $2, standalone = true, "clientNonce" = NULL
         FROM unnest($3::text[], $4::text[]) AS f(id, key) WHERE x.id = f.id`,
      [home.id, row.user_id, moved.map((m) => m.id), moved.map((m) => m.key)],
    );
  } catch (error) {
    // The next try copies them again.
    for (const { key } of moved) await files.remove(key, contextOf(row, home.id)).catch(() => undefined);
    throw error;
  }
}

/**
 * As whom the space is deleted: somebody who owns it and is in another space of the business, as upstream asks. That is its
 * person, or once they have left the business an owner of it, who is let in only now that the chat is closed and paused.
 */
async function standIn(query: SqlQuery, row: Row, now: Date): Promise<{ userId: string; from: string }> {
  const [one] = await rowsOf<{ user: string; space: string }>(
    query,
    `SELECT m."userId" AS user, s.id AS space FROM spaces s JOIN space_members m ON m."spaceId" = s.id
      WHERE s."organizationId" = $1 AND s."deletingAt" IS NULL AND NOT starts_with(s.id, '${PRIVATE_SPACE_PREFIX}')
        AND (m."userId" = $2 OR m.role = 'owner')
      ORDER BY (m."userId" = $2) DESC, (s.id = $3) DESC, s."isDefault" DESC, m."createdAt", m.id LIMIT 1`,
    [row.org_id, row.user_id, row.home_space],
  );
  if (!one) throw new Error("nobody of the business is left to delete it");
  await query(
    `INSERT INTO space_members (id, "spaceId", "organizationId", "userId", role, "createdAt") VALUES ($1, $2, $3, $4, 'owner', $5)
     ON CONFLICT ("spaceId", "userId") DO UPDATE SET role = 'owner'`,
    [randomUUID(), row.space_id, row.org_id, one.user, now],
  );
  return { userId: one.user, from: one.space };
}

/** The columns that tie a row to a chat, in upstream's tables and ours. */
const COLUMNS: Record<string, "space" | "bots" | "threads" | "runs"> = {
  spaceId: "space", space_id: "space",
  botId: "bots", bot_id: "bots", stick_id: "bots", stick: "bots",
  threadId: "threads", thread_id: "threads", thread: "threads",
  runId: "runs", run_id: "runs", run: "runs",
};
/**
 * What stays: how much was used, in numbers, and who did what when, with none of the words; the files; the chat's own row, which goes last; and
 * a Pulsar sign-in, should it ever have one: whoever closes accounts finds by that row which to switch off. */
const STAYS = /^(usage_records|sticks_credit_.*|audit_.*|billing_.*|artifacts|sticks_private|sticks_pulsar_tokens)$/;

/**
 * The rows about it that no deletion of upstream's takes: the engine's own tables, and those of upstream that are tied to
 * nothing. Read from the database itself, so a table that comes later is in it. Then the jobs that gave up on it.
 */
async function sweep(query: SqlQuery, space: string, ids: Ids): Promise<void> {
  const found = await rowsOf<{ table: string; column: string }>(
    query,
    `SELECT c.table_name AS table, c.column_name AS column FROM information_schema.columns c
       JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
      WHERE c.table_schema = current_schema() AND t.table_type = 'BASE TABLE' AND c.column_name = ANY($1)
      ORDER BY c.table_name, c.column_name`,
    [Object.keys(COLUMNS)],
  );
  const failed: string[] = [];
  for (const { table, column } of found) {
    if (STAYS.test(table)) continue;
    const of = COLUMNS[column]!;
    const values = of === "space" ? [space] : ids[of];
    if (!values.length) continue;
    try {
      await query(`DELETE FROM ${q(table)} WHERE ${q(column)}::text = ANY($1)`, [values]);
    } catch (error) {
      failed.push(`${table}.${column}: ${error instanceof Error ? (error.message.split("\n")[0] ?? "") : String(error)}`);
    }
  }
  await query(
    `DELETE FROM sticks_jobs WHERE state = 'dead' AND EXISTS (SELECT 1 FROM unnest($1::text[]) i WHERE position(i IN payload::text) > 0)`,
    [[space, ...ids.bots, ...ids.threads, ...ids.runs]],
  ).catch(missing);
  if (failed.length) throw new Error(`rows are left: ${failed.join("; ")}`);
}
