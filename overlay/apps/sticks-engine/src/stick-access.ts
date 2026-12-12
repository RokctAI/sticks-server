// Who may act for a Stick. A Stick belongs to one organization (its space's). A signed-in person may act for it when they
// are a member of that organization and either hold its owner or admin role, or are the person the Stick is assigned to
// (assigned-people.ts). Thread and message ids resolve to their Stick first, so a route keyed by a thread or a request
// id is checked against that Stick's organization, never against whatever organization the caller names.
import type { SqlQuery } from "./plugin-draft-store.js";
import { isAssignedTo } from "./assigned-people.js";
import { isGuestSession } from "./pulsar-session.js";

export type StickRef = { id: string; org: string };

/** The Stick and organization behind a Stick id or a thread id. */
export async function stickRef(query: SqlQuery, stick: unknown, thread: unknown): Promise<StickRef | undefined> {
  const rows = (typeof stick === "string" && stick
    ? await query(`SELECT b.id, s."organizationId" AS org FROM bots b JOIN spaces s ON s.id = b."spaceId" WHERE b.id = $1`, [stick])
    : typeof thread === "string" && thread
      ? await query(`SELECT b.id, s."organizationId" AS org FROM threads t JOIN bots b ON b.id = t."botId" JOIN spaces s ON s.id = b."spaceId" WHERE t.id = $1`, [thread])
      : []) as Array<{ id: string; org: string }>;
  return rows[0];
}

/** The thread a chat message belongs to (a Stick's reply in events, or a message in messages), or undefined. */
export async function threadOfMessage(query: SqlQuery, messageId: string): Promise<string | undefined> {
  const rows = (await query(
    `SELECT e."threadId" AS tid FROM events e WHERE e.id = $1 UNION ALL SELECT m."threadId" AS tid FROM messages m WHERE m.id = $1 LIMIT 1`,
    [messageId],
  )) as Array<{ tid: string }>;
  return rows[0]?.tid;
}

/** Pulsar user names hold no "/"; inside the engine a tenant's users are "<tenant>/<name>" (tenants.ts engineUserId). */
export function pulsarNameOf(userId: string): string {
  const slash = userId.lastIndexOf("/");
  return slash >= 0 ? userId.slice(slash + 1) : userId;
}

/** Owner and admin roles; the member role column can hold more than one, comma separated. */
export function holdsOrgAdminRole(role: string | null | undefined): boolean {
  return String(role ?? "").split(",").map((r) => r.trim()).some((r) => r === "owner" || r === "admin");
}

/** The signed-in person behind a session token, with their organization. Guests and unknown sessions are undefined. */
export async function signedPersonOf(query: SqlQuery, raw: string, now: Date = new Date()): Promise<{ userId: string; org: string; role: string | null } | undefined> {
  const rows = (await query(
    `SELECT se."userId" AS uid, m."organizationId" AS org, m.role AS role FROM session se
       JOIN member m ON m."userId" = se."userId"
      WHERE se.token = $1 AND se."expiresAt" > $2
      ORDER BY m."createdAt" ASC LIMIT 1`,
    [raw, now],
  )) as Array<{ uid: string; org: string; role: string | null }>;
  if (!rows[0] || (await isGuestSession(query, raw, now))) return undefined;
  return { userId: rows[0].uid, org: rows[0].org, role: rows[0].role };
}

/** Whether the session token may act for this Stick: same organization, and owner/admin or the assigned person. */
export async function mayActForStick(query: SqlQuery, raw: string | undefined, stick: StickRef, now: Date = new Date()): Promise<boolean> {
  if (!raw) return false;
  const rows = (await query(
    `SELECT se."userId" AS uid, m.role AS role FROM session se JOIN member m ON m."userId" = se."userId"
      WHERE se.token = $1 AND se."expiresAt" > $2 AND m."organizationId" = $3 LIMIT 1`,
    [raw, now, stick.org],
  )) as Array<{ uid: string; role: string | null }>;
  if (!rows[0]) return false;
  if (holdsOrgAdminRole(rows[0].role)) return true;
  return isAssignedTo(query, stick.id, pulsarNameOf(rows[0].uid));
}
