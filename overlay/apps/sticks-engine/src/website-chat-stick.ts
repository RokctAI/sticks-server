// The Stick that answers a business's website chat (Ray 2026-12-28: "Website chat doesn't have dedicated stick?"). The
// picture he approved on 2026-12-26 shows a Customer care Stick of the business, so each business gets one of its own the
// moment its chat is switched on: under its chief of staff, in the team like any other. A business whose planned team has
// somebody for visitors already (Supacharge's Parent and student support, preset-team-list.ts) uses that one.
//
// It lends the chat its name and its face. The answers themselves are plain model calls that reach nothing (website-chat.ts),
// so what a visitor types never gets to this Stick, its memory or its tools, and it opens no records.
import { businessChiefs } from "./business-chiefs.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { CHAT_STICK_SPAWN_PREFIX, presetTeam } from "./preset-team-list.js";
import { fixedId, presetMemberId } from "./preset-teams.js";
import { businessCountry, namedStick } from "./stick-names.js";
import { ensureStickSetup } from "./stick-setup.js";
import type { Tenant } from "./tenants.js";

export const CHAT_STICK_ROLE = "Customer care";
export const CHAT_STICK_PURPOSE = "Answers visitors on the website";
export const CHAT_STICK_COLOR = "#12A594";
export const CHAT_STICK_INSTRUCTIONS =
  "You are this business's customer care Stick. Your name and face are on the chat of its website. That chat answers by itself " +
  "from what the website says: you don't see it here, and nothing a visitor types reaches you. The owner reads those chats in the " +
  "app under Tasks, Business, Website chat, and a visitor who wants a person waits there and under Asks; say so when you are asked. " +
  "Here you help the owner with customers: when they give you a question or a complaint, draft a warm, short and plain answer for " +
  "them to send. Use only what they or the website say, and promise no price, date, discount or refund that isn't there. You send " +
  "nothing to a customer yourself. You are a Stick, never a bot, and you never name the engine.";

export type ChatStick = { id: string; name: string };

const alive = async (query: SqlQuery, spaceId: string, id: string): Promise<ChatStick | undefined> =>
  ((await query(`SELECT id, name FROM bots WHERE id = $1 AND "spaceId" = $2 AND "archivedAt" IS NULL`, [id, spaceId])) as ChatStick[])[0];

/**
 * Who answers for this business: the Stick its owner picked, while it works there; else the one its team has for visitors;
 * else its own Customer care Stick, made now. One that the owner archived comes back, because switching the chat on without
 * picking anybody asks for it. Undefined when nobody leads the business yet: then the owner picks a Stick.
 */
export async function chatStick(query: SqlQuery, business: Pick<Tenant, "tenant" | "spaceId">, picked?: string, now: Date = new Date()): Promise<ChatStick | undefined> {
  const { tenant, spaceId } = business;
  const theirs = picked ? await alive(query, spaceId, picked) : undefined;
  if (theirs) return theirs;
  const planned = presetTeam(tenant)?.members.find((m) => m.visitors);
  const support = planned && (await alive(query, spaceId, presetMemberId(spaceId, planned.key)));
  if (support) return support;

  const chief = (await businessChiefs(query)).find((c) => c.spaceId === spaceId);
  if (!chief) return undefined;
  const id = fixedId(`sticks-website-chat:${spaceId}`), stick = { id, spaceId, userId: chief.userId };
  const back = (await query(`UPDATE bots SET "archivedAt" = NULL, "updatedAt" = $3 WHERE id = $1 AND "spaceId" = $2 RETURNING id`, [id, spaceId, now])) as unknown[];
  if (!back.length) {
    const named = await namedStick(query, chief.userId, CHAT_STICK_ROLE, CHAT_STICK_PURPOSE, CHAT_STICK_INSTRUCTIONS, await businessCountry(query, spaceId));
    await query(
      `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "spawnKey", "parentBotId", "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10) ON CONFLICT DO NOTHING`,
      [id, spaceId, chief.userId, named.name, named.description, named.instructions, CHAT_STICK_COLOR, `${CHAT_STICK_SPAWN_PREFIX}${spaceId}`, chief.id, now],
    );
  }
  await ensureStickSetup(query, stick, now);
  return alive(query, spaceId, id);
}
