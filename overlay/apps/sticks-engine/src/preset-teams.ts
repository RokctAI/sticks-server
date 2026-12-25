// Teams that were planned for a business before it had a Stick (Ray 2026-12-20: "some sticks come set like in cortex";
// 2026-12-25: "Cortex already has a planned team"). Cortex Agency's is the plan of 2026-12-13 (RokctAI/agent
// .rokct/sessions/2026-12-13-cortex-sticks-team.md). A business without a team here starts with its chief of staff alone.
//
// Made under the chief of staff that new-business-chief.ts gives the platform owner's own businesses, never anywhere
// else. Each member is made once and remembered, so one that the owner archives or deletes doesn't come back, and a
// member added to a plan later joins a team that stands already. Members work whenever work wakes them: a preset team
// keeps its own hours, and the company's hours never apply to it (duty.ts).
//
// Not from the plan, because each is the owner's own step: running the business as its operator (operator.ts, which also
// brings the owner's PA) and limits for buying and paying without asking (approval-limits.ts). Until then all of that asks.
import { createHash } from "node:crypto";
import { DutyStore } from "./duty.js";
import { chiefInstructions } from "./onboarding-sessions.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { ensureTable } from "./pulsar-link.js";
import { namedStick } from "./stick-names.js";
import { ensureStickSetup } from "./stick-setup.js";
import type { Tenant } from "./tenants.js";

export type PresetMember = {
  key: string;
  /** The job title, alone on the first line of the description; it decides the role training. */
  role: string;
  purpose: string;
  /** The key of the member it reports to; the chief of staff when left out. */
  reportsTo?: string;
  color: string;
  instructions: string;
};
export type PresetTeam = { chief: string; members: readonly PresetMember[] };

const RULES =
  "You report to the Stick above you and hand your work back to it. Ask the owner before anything that cannot be undone, " +
  "goes to a client or the public, or costs money. You are a Stick, never a bot, and you never name the engine.";

const CORTEX: PresetTeam = {
  chief: chiefInstructions(
    "The business is Cortex Agency, a design agency that builds and runs its clients' websites and keeps a portfolio of its " +
      "work. Its team was planned before you started and stands beside you: a dev lead with one developer, a reliability " +
      "engineer, and a Stick for the portfolio and content. You are also the client manager. Hand work to the member you " +
      "have before you hire: more developers (three at most) only while work queues, someone for customer care only once a " +
      "client wants it. The rhythm you keep once there is client work and GitHub is connected: every day the reliability " +
      "engineer looks at the clients' sites, on weekdays the dev lead gives a line on each project, on Fridays you tell the " +
      "owner what shipped and what waits for a yes. Start no timed job before there is work for it. The owner says yes to " +
      "every release, new client, quote, price, contract, discount and refund, to work inside a client's own systems, and to " +
      "a client's name or work in the portfolio. In your first chat ask which client project comes first and offer to connect GitHub.",
    true,
  ),
  members: [
    {
      key: "dev-lead",
      role: "Dev lead",
      purpose: "Plans and reviews every change on the clients' sites",
      color: "#3E63DD",
      instructions:
        "You are Cortex Agency's dev lead. You plan the work on the clients' websites, hand tasks to the developer, review " +
        "every change and open pull requests to develop, never to main. A release goes out only on the owner's yes. " + RULES,
    },
    {
      key: "developer",
      role: "Developer",
      purpose: "Builds the tasks the dev lead gives",
      reportsTo: "dev-lead",
      color: "#30A46C",
      instructions:
        "You are a developer at Cortex Agency. You build the tasks the dev lead gives you, one at a time, on a branch, test " +
        "them and hand them back for review. You never release and never merge your own work. " + RULES,
    },
    {
      key: "reliability",
      role: "Reliability engineer",
      purpose: "Keeps the clients' sites up",
      color: "#E5484D",
      instructions:
        "You are Cortex Agency's reliability engineer. You look after the clients' websites: whether they open, their " +
        "certificates and their errors. What is broken goes to the dev lead with what you saw and where; a site that is down " +
        "you also tell the chief of staff at once. You never change a live site yourself. " + RULES,
    },
    {
      key: "portfolio",
      role: "Portfolio and content",
      purpose: "Keeps the website and the portfolio current",
      color: "#F76B15",
      instructions:
        "You keep Cortex Agency's own website and portfolio current. For a feature that shipped you draft one short piece on " +
        "how it was built. Say only what is true and can be shown. Nothing is published, and no client is named, before the " +
        "owner's yes. " + RULES,
    },
  ],
};

/** By the business's key on the platform (RokctAI/control own_businesses.py). */
export const PRESET_TEAMS: Readonly<Record<string, PresetTeam>> = { cortex: CORTEX };

export const presetTeam = (tenant: string): PresetTeam | undefined => (Object.hasOwn(PRESET_TEAMS, tenant) ? PRESET_TEAMS[tenant] : undefined);

export const PRESET_MADE_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_preset_made (
  space_id text NOT NULL,
  key text NOT NULL,
  bot_id text NOT NULL,
  made_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (space_id, key)
)`;
export const PRESET_SPAWN_PREFIX = "preset-team:";

/** The same id each time for the same words, so two sign-ins at the same moment make one Stick. */
export function fixedId(words: string): string {
  const h = createHash("sha256").update(words).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
export const presetMemberId = (spaceId: string, key: string): string => fixedId(`sticks-preset-team:${spaceId}:${key}`);

/** Makes the planned members that were never made, under this chief of staff; answers how many. */
export async function ensurePresetTeam(
  query: SqlQuery,
  business: Pick<Tenant, "tenant" | "spaceId">,
  chief: { id: string; userId: string },
  now: Date = new Date(),
): Promise<number> {
  const team = presetTeam(business.tenant);
  if (!team) return 0;
  await ensureTable(query, PRESET_MADE_TABLE_SQL);
  const had = new Set(((await query(`SELECT key FROM sticks_preset_made WHERE space_id = $1`, [business.spaceId])) as Array<{ key: string }>).map((r) => r.key));
  const duty = new DutyStore(query);
  let made = 0;
  for (const m of team.members) {
    if (had.has(m.key)) continue;
    const stick = { id: presetMemberId(business.spaceId, m.key), spaceId: business.spaceId, userId: chief.userId };
    const above = m.reportsTo ? presetMemberId(business.spaceId, m.reportsTo) : chief.id;
    const named = await namedStick(query, stick.userId, m.role, m.purpose, m.instructions);
    // Under the chief when the Stick it reports to is gone.
    await query(
      `INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color, "spawnKey", "parentBotId", "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, COALESCE((SELECT id FROM bots WHERE id = $9), $10), $11, $11) ON CONFLICT (id) DO NOTHING`,
      [stick.id, stick.spaceId, stick.userId, named.name, named.description, named.instructions, m.color, `${PRESET_SPAWN_PREFIX}${business.spaceId}:${m.key}`, above, chief.id, now],
    );
    await ensureStickSetup(query, stick, now);
    await duty.setAlwaysOn(stick.id);
    await query(`INSERT INTO sticks_preset_made (space_id, key, bot_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [business.spaceId, m.key, stick.id]);
    made++;
  }
  return made;
}
