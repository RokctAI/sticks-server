// Whose apps a Stick may open (agent queue item 393). The rule is Pulsar's (core pulsar/connector_access.py): an app
// belongs to the person who connected it, a Stick opens it only for the person who asked, and a Stick nobody asked
// opens none. Pulsar knows a person by the name they sign in with. The engine's user row holds a made-up .invalid
// address instead (pulsar-session.ts placeholderEmail), which Pulsar has never heard of, so a business's Sticks found
// nothing connected. The name itself is in the engine's user id, after the tenant (tenants.ts engineUserId).
//
// Every place that names a person to Pulsar gets the name here:
// - pulsarNameFor: one person, for one Stick. Nobody when they are not in the Stick's own business any more.
// - askerOfRun: the person who asked for a run, or nobody when that is someone else or cannot be told.
import type { SqlQuery } from "./plugin-draft-store.js";
import { BY_ITSELF } from "./run-from.js";
import { ensureTenantsTable, withoutTimesSql } from "./tenants.js";

/** Plain-id users that are no one in Pulsar: a sign-up's stand-in, a lesson's people, an emptied deleted account. */
const NOBODY_DOMAINS = ["onboarding.sticks.invalid", "lesson.sticks.invalid", "deleted.sticks.invalid"];

/**
 * SQL: the Pulsar name of user row `u` in tenant row `t` (left joined, sticks_tenants), else NULL.
 * - A real address is the platform's own administrator (userIdentity), and Pulsar answers to that email. It counts in
 *   Sticks Platforms and the one-tenant setup only, never in a business.
 * - A tenant's user is "<user_prefix>/<name>"; any other id in that tenant is a stand-in, never a person.
 * - The one-tenant setup keeps plain ids.
 * - A deleted account is nobody, though what it made keeps its id: its email may be somebody else's by now (agent queue
 *   item 1130).
 */
export function pulsarNameSql(u: string, t: string): string {
  return `CASE
    WHEN ${u}.email LIKE '%@deleted.sticks.invalid' THEN NULL
    WHEN ${u}.email NOT LIKE '%.sticks.invalid' AND (${t}.org_id IS NULL OR ${t}.legacy OR ${t}.platform) THEN lower(${u}.email)
    WHEN ${t}.org_id IS NOT NULL AND NOT ${t}.legacy THEN
      CASE WHEN starts_with(${u}.id, ${t}.user_prefix || '/') THEN ${withoutTimesSql(`substr(${u}.id, length(${t}.user_prefix) + 2)`)} END
    WHEN position('/' in ${withoutTimesSql(`${u}.id`)}) = 0 AND split_part(${u}.email, '@', 2) NOT IN (${NOBODY_DOMAINS.map((d) => `'${d}'`).join(", ")}) THEN ${withoutTimesSql(`${u}.id`)}
  END`;
}

/** How many people are in a space, sign-up stand-ins left out. */
export async function peopleInSpace(query: SqlQuery, spaceId: string): Promise<number> {
  const rows = (await query(
    `SELECT count(*)::int AS n FROM space_members m JOIN "user" u ON u.id = m."userId"
      WHERE m."spaceId" = $1 AND split_part(u.email, '@', 2) <> 'onboarding.sticks.invalid'`,
    [spaceId],
  )) as Array<{ n: number }>;
  return rows[0]?.n ?? 0;
}

/** A name Pulsar can be sent: it goes in a header, and Pulsar reads at most 140 characters of it (pulsar-signing.ts),
 *  so a longer or unprintable one is left out rather than cut into someone else's name. */
export function sendableName(name: string | null | undefined): string | undefined {
  return name && /^[\x21-\x7e]([\x20-\x7e]{0,138}[\x21-\x7e])?$/.test(name) ? name : undefined;
}

/** The name Pulsar knows this engine user by, for a call of this Stick. Undefined unless they are in its business. */
export async function pulsarNameFor(query: SqlQuery, stickId: string, userId: string): Promise<string | undefined> {
  await ensureTenantsTable(query);
  const rows = (await query(
    `SELECT ${pulsarNameSql("u", "t")} AS name
       FROM bots b JOIN spaces s ON s.id = b."spaceId"
       JOIN member m ON m."organizationId" = s."organizationId" AND m."userId" = $2
       JOIN "user" u ON u.id = m."userId"
       LEFT JOIN sticks_tenants t ON t.org_id = s."organizationId"
      WHERE b.id = $1`,
    [stickId, userId],
  )) as Array<{ name: string | null }>;
  return sendableName(rows[0]?.name);
}

export type AskedRun = {
  id: string;
  botId: string;
  spaceId: string;
  userId: string;
  trigger: string;
  sourceMessageId: string | null;
  delegatedFromRunId: string | null;
  routineId: string | null;
};

/**
 * The engine user who asked, and the routine the work started from, if it was one (mailbox-check.ts callerFor).
 * `unasked`: nobody did. The engine started the Stick by itself, and this is the person it belongs to.
 */
export type Asker = { userId: string; routineId?: string; unasked?: true };

export type AskerDeps = {
  run: (id: string) => Promise<AskedRun | null>;
  /** The run of the Stick whose message woke this one: the message's own note of where it was sent from. */
  senderRunOf: (messageId: string) => Promise<string | undefined>;
  /** How many people are in the space, sign-up stand-ins left out. */
  peopleIn: (spaceId: string) => Promise<number>;
  /** The run that started this one, or BY_ITSELF (run-from.ts). null: a person did. undefined: not kept. */
  startedFrom: (runId: string) => Promise<string | null | undefined>;
};

/** How far a chain of Sticks asking Sticks is followed back. Longer ones count as nobody asking. */
const MAX_STEPS = 12;

/**
 * The engine user who asked for this run, or undefined. A run carries a person's id also when that person did not ask:
 * - `someoneElse`: the run answers a message from another person in a shared chat app (upstream's own check);
 * - a Stick was woken by another Stick: the person is the one who asked that Stick, followed back to the first run.
 *   A Stick of another space, or a chain that cannot be followed, is not the person asking;
 * - a ticket wakes its Stick as the person who made the Stick, whoever wrote the ticket. With one person in the space
 *   that is them; with more nobody can tell. A ticket a Stick wrote is followed back to who asked that Stick, and one
 *   nobody knows the writer of has no person;
 * - a Stick with work left is pushed on by the engine: that run is for whoever the run before it was for.
 * - the engine starts a Stick by itself, for a board that sits or a question from another business: nobody asked. Its own
 *   person's name goes along, marked, because such a run opens less (mailbox-check.ts).
 * A routine runs for the person whose routine it is (only they can edit it). The answer names that routine, because what
 * the engine itself scheduled opens less (mailbox-check.ts).
 */
export async function askerOfRun(deps: AskerDeps, stickId: string, runId: string, someoneElse: boolean): Promise<Asker | undefined> {
  if (someoneElse) return undefined;
  const first = await deps.run(runId);
  if (!first || first.botId !== stickId) return undefined;
  const asker = (from: AskedRun): Asker => ({ userId: first.userId, ...(from.trigger === "routine" && from.routineId ? { routineId: from.routineId } : {}) });
  let at = first;
  let relayed = false;
  for (let step = 0; step < MAX_STEPS; step++) {
    let from: string | null | undefined;
    if (at.trigger === "bot_message") {
      relayed = true;
      from = at.sourceMessageId ? await deps.senderRunOf(at.sourceMessageId) : undefined;
    } else if (at.trigger === "helper" || at.trigger === "helper_result") {
      from = at.delegatedFromRunId;
    } else if (at.trigger === "tickets") {
      const writer = (await deps.peopleIn(at.spaceId)) === 1 ? await deps.startedFrom(at.id) : undefined;
      if (writer === null) return asker(at);
      relayed = true;
      from = writer;
    } else {
      // A run the engine pushed on goes back to the run before it. A follow-up with none is a person's own message.
      if (at.trigger === "follow_up") from = await deps.startedFrom(at.id);
      if (from === BY_ITSELF) return { ...asker(at), unasked: true };
      // Upstream's check covered the run itself, not the run of a Stick that passed a chat app's message on.
      if (!from) return relayed && at.trigger === "messaging" ? undefined : asker(at);
    }
    const before = from ? await deps.run(from) : null;
    if (!before || before.spaceId !== first.spaceId || before.userId !== first.userId) return undefined;
    at = before;
  }
  return undefined;
}
