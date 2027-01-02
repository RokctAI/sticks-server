// The chief of staff starts the onboarding (Ray 2027-01-01, on his business Helios: "i registered helios and i didnt pass
// through onboarding"). The questions a business's plan is made from were meant for a chat right after the sign-up
// (onboarding-sessions.ts), but no page ever opened that chat, so nobody was asked anything (agent queue items 116 and
// 1268). Now the chief of staff that the owner's first sign-in makes (new-business-chief.ts) writes first: who it is, and
// the first question. Fixed words, so the hello costs no credits and is there within a minute.
//
// Once for each chief, ever. Nothing is said where the plan stands already, or where somebody has written to the chief
// before. Answers that were brought in for the owner (agent "Plan Answer Ready") are not asked again: the hello says where
// they wait. The account of somebody who signed up for their own life has no business plan, so its chief only says hello.
//
// While the plan is open the chief's instructions hold SETUP_GUIDE, which says how to go on with the questions. A new chief is
// made with it, and the boards' pass takes it out once the plan is there (onboarding-gate.ts).
import type { SqlQuery } from "./plugin-draft-store.js";
import { ensureTable } from "./pulsar-link.js";
import type { Lead } from "./board-notes.js";
import { ONBOARDING_WAIT_SQL, ONBOARDING_WAIT_WORDS, ONBOARDING_WAIT_WORDS_SQL } from "./onboarding-wait-table.js";
import { helloOfTemplate, templateOf } from "./business-template.js";
import type { StartTemplate } from "./company-templates.js";
import { ensureTenantsTable } from "./tenants.js";

/** How often it looks for a chief that hasn't said hello. */
export const FIRST_HELLO_EVERY_MS = 30_000;

/** said: whether a hello was written; false where there was no need. */
export const FIRST_HELLO_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_first_hello (
  bot_id text PRIMARY KEY,
  said boolean NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
)`;

/** What Pulsar says about a business's plan (agent SDK api.sticks.onboarding_status). */
export type SetupState = { done: boolean; ready: number; personal: boolean };

/** Reads { message: { done, ready, personal } }; undefined when it says nothing clear. An older server sends only done. Pure; tested. */
export function setupStateFrom(ok: boolean, body: unknown): SetupState | undefined {
  const m = (body as { message?: { done?: unknown; ready?: unknown; personal?: unknown } } | undefined)?.message;
  if (!ok || typeof m?.done !== "boolean") return undefined;
  return { done: m.done, ready: typeof m.ready === "number" && m.ready > 0 ? m.ready : 0, personal: m.personal === true };
}

/** Where the owner answers on a page instead, in the Sticks app. */
export const SETUP_PAGE = "Tasks, Business, Set up this business";

/** The hello. Short, as a person would text it (Ray 2026-12-29: "WhatsApp chat style"). Pure; tested. */
export function helloText(stick: string, company: string, state: SetupState, template?: StartTemplate): string {
  const where = company || "your business";
  if (state.personal) return `Hi, I'm ${stick}, your first Stick. What would you like help with first?`;
  if (template) return `Hi, I'm ${stick}, your chief of staff at ${where}. ${helloOfTemplate(template)}`;
  if (state.ready > 0) {
    return `Hi, I'm ${stick}, your chief of staff at ${where}. What you wrote down about the business is ready for your OK, so your team can work from it: ${SETUP_PAGE}.`;
  }
  return (
    `Hi, I'm ${stick}, your chief of staff at ${where}. A few questions first, so your team can work from your plan. What does ${company || "the business"} do, and for whom?\n\n` +
    `Rather fill it in yourself? Go to ${SETUP_PAGE}.`
  );
}

const GUIDE_START = "<!-- sticks-setup:start -->";
const GUIDE_END = "<!-- sticks-setup:end -->";
export const SETUP_GUIDE =
  `${GUIDE_START}\n` +
  "Setting up this business with the owner: its plan isn't there yet, and board and team meetings wait for it. When " +
  "the owner answers your hello, or writes to you and hasn't been asked yet, read business_plan_questions and go through the " +
  "needed questions with them, one short question in each message, in their language and in plain words, with an example " +
  "where it helps. These take the place of any other first questions in your instructions, except those of a template that the business was started from: ask those first. Don't ask what they told you already: say " +
  "what you have and let them correct it. Once they have told you a little, propose the answer yourself where it is a matter " +
  "of judgement (who the customers are, the vision, how to win customers, risks), say that it is your idea and ask whether it " +
  "is right; their yes makes it their answer. Never propose a fact that only they can know: numbers, dates, names, " +
  "addresses, registrations, turnover, staff. Keep each answer in your memory until it is saved. Once you have every needed " +
  "answer, save them with business_plan_save, and then offer the questions that are left. If the owner wants something else " +
  "first, do that, and come back to the questions once when it is done, not in every message. They can also answer on a " +
  `page in the app: ${SETUP_PAGE}. Only with the owner: never bring it up with anybody else.\n` +
  GUIDE_END;

type Chief = Lead & { name: string; org: string; fresh: boolean };

export type FirstHelloDeps = {
  query: SqlQuery;
  state: (chief: { id: string }) => Promise<SetupState | undefined>;
  /** The company's name in its own Pulsar, or "" when that can't be asked now. */
  businessName: (org: string) => Promise<string>;
  postNote: (stick: Lead, text: string) => Promise<void>;
  /** Makes the Pulsar accounts of new Sticks now, which otherwise takes up to a quarter of an hour. */
  accounts: () => Promise<unknown>;
  now?: () => Date;
};

/** One look at the chiefs that haven't said hello; answers how many did now. `freshOnly`: those made in the last hour, for
 * the look that comes round often; the boards' pass looks at every one. */
export async function firstHelloPass(deps: FirstHelloDeps, freshOnly = false): Promise<number> {
  const { query } = deps;
  const now = deps.now?.() ?? new Date();
  await ensureTenantsTable(query);
  await ensureTable(query, FIRST_HELLO_TABLE_SQL);
  const chiefs = (await query(
    `SELECT b.id, b."spaceId", b."userId", b.name, t.org_id AS org, b."createdAt" > $1 AS fresh
       FROM bots b JOIN sticks_tenants t ON t.space_id = b."spaceId"
      WHERE b."archivedAt" IS NULL AND b."parentBotId" IS NULL AND NOT t.platform AND b."spawnKey" LIKE 'chief-of-staff:%'
        AND NOT EXISTS (SELECT 1 FROM sticks_first_hello h WHERE h.bot_id = b.id)
      ORDER BY b."createdAt" ASC`,
    [new Date(now.getTime() - 60 * 60_000)],
  )) as Chief[];
  let said = 0;
  let madeAccounts = false;
  for (const chief of chiefs) {
    if (freshOnly && !chief.fresh) continue;
    let state = await deps.state(chief).catch(() => undefined);
    if (!state && chief.fresh && !madeAccounts) {
      madeAccounts = true;
      await deps.accounts().catch(() => undefined);
      state = await deps.state(chief).catch(() => undefined);
    }
    if (!state) continue; // not reached: the next look asks again
    const open = !state.done && !state.personal;
    if (open) await addSetupGuide(query, chief.id, now);
    else await endSetup(query, chief.spaceId, now);
    const talked = (await query(
      `SELECT 1 FROM messages m JOIN threads t ON t.id = m."threadId" WHERE t."botId" = $1 AND m.role = 'user' AND m."authorUserId" IS NOT NULL LIMIT 1`,
      [chief.id],
    )) as unknown[];
    const hello = !state.done && !talked.length;
    if (hello) {
      // Posted before it is recorded, so a failed post is tried again at the next look.
      await deps.postNote(chief, helloText(chief.name, await deps.businessName(chief.org), state, await templateOf(query, chief.spaceId)));
      said++;
      // It asks the questions itself, so the note that meetings wait for them has nothing to add (onboarding-gate.ts).
      if (open) {
        await query(ONBOARDING_WAIT_SQL, []);
        await query(ONBOARDING_WAIT_WORDS_SQL, []);
        await query(`INSERT INTO sticks_onboarding_wait (space_id, words) VALUES ($1, $2) ON CONFLICT (space_id) DO UPDATE SET words = EXCLUDED.words`, [chief.spaceId, ONBOARDING_WAIT_WORDS]);
      }
    }
    await query(`INSERT INTO sticks_first_hello (bot_id, said) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [chief.id, hello]);
  }
  return said;
}

async function addSetupGuide(query: SqlQuery, stickId: string, now: Date): Promise<void> {
  await query(
    `UPDATE bots SET instructions = ltrim(rtrim(COALESCE(instructions, '')) || E'\\n\\n' || $2, E'\\n'), "updatedAt" = $4
      WHERE id = $1 AND position($3 IN COALESCE(instructions, '')) = 0`,
    [stickId, SETUP_GUIDE, GUIDE_START, now],
  );
}

/** The plan is there, or there is none to make: the guide goes from every Stick of the space. */
export async function endSetup(query: SqlQuery, spaceId: string, now: Date = new Date()): Promise<void> {
  await query(
    `UPDATE bots SET instructions = regexp_replace(instructions, $2, ''), "updatedAt" = $3 WHERE "spaceId" = $1 AND position($4 IN COALESCE(instructions, '')) > 0`,
    [spaceId, `\\s*${GUIDE_START}.*${GUIDE_END}`, now, GUIDE_START],
  );
}

/** How long a new chief keeps other invitations to itself while the owner answers its questions. */
export const QUIET_DAYS = 3;
/** SQL: this Stick (bots b) was made in the last days and still asks its owner about the business. */
export const STILL_ASKING_SQL = `(b."createdAt" > now() - interval '${QUIET_DAYS} days' AND position('${GUIDE_START}' IN COALESCE(b.instructions, '')) > 0)`;
