// Who is really on a Stick's team, told to it at every turn (Ray 2026-12-28: "Reliability engineer says there is a stick for
// security but we don't have that yet"). Its own instructions said so, and other texts speak of roles that a business may not
// have. So the last word is the team as it stands now, for every role: a Stick that was put away or never made isn't on it.
//
// - Only the Sticks of the person this turn is for are named. Of anybody else's, only that there are some.
// - The hub's senior chief of staff also hears what the hub is and which companies it reaches (chief-talk.ts), by name, and a
//   company's chief of staff that there is a senior one: when to write to each other (Ray 2026-12-31: "All chief need to learn
//   how to use this tool"). It is a note at every turn, so the chiefs that were made before know it as well.
// - The host of a lesson, the onboarding chat and a website's chat talk to outsiders: they hear nothing of a team.
import { SENIOR_CHIEF_SPAWN_KEY } from "./hub-team.js";
import { LESSON_HOST_SPAWN_PREFIX } from "./lesson-host.js";
import { ONBOARDING_SPAWN_KEY } from "./onboarding-stick.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { CHAT_STICK_SPAWN_PREFIX } from "./preset-team-list.js";
import { withoutPronouns } from "./stick-names.js";
import { PRIVATE_SPAWN_PREFIX } from "./private-stick-key.js";

/** A longer team is named up to here; the rest is counted. */
const MOST = 40;
const OUTSIDE = [LESSON_HOST_SPAWN_PREFIX, ONBOARDING_SPAWN_KEY, CHAT_STICK_SPAWN_PREFIX, PRIVATE_SPAWN_PREFIX];

export type Mate = { id: string; name: string; description: string | null; spawnKey: string | null; userId: string };

const line = (text: string) => text.replace(/[\s[\]]+/g, " ").trim().slice(0, 60);
const role = (m: Pick<Mate, "description">) => line(withoutPronouns(m.description).split("\n")[0]!);

/** The Sticks that work for the business itself. */
export const insideTeam = (team: readonly Mate[]): Mate[] => team.filter((m) => !OUTSIDE.some((p) => (m.spawnKey ?? "").startsWith(p)));

/** The note. Undefined for a Stick that talks to outsiders. Pure; tested. */
export function teamNote(team: readonly Mate[], self: string, userId: string): string | undefined {
  const me = team.find((m) => m.id === self);
  if (!me || OUTSIDE.some((p) => (me.spawnKey ?? "").startsWith(p))) return undefined;
  const inside = insideTeam(team);
  const mine = inside.filter((m) => m.userId === userId || m.id === self);
  const others = inside.length - mine.length;
  const named = mine.slice(0, MOST).map((m) => [line(m.name), [role(m), m.id === self ? "you" : ""].filter(Boolean).join(", ")].filter(Boolean)).map(([name, is]) => (is ? `${name} (${is})` : name));
  return [
    `[Note from Sticks] The Sticks on this team now: ${named.join("; ")}${mine.length > MOST ? `; and ${mine.length - MOST} more` : ""}.`,
    others ? `Other people here have ${others} of their own.` : "There is nobody else.",
    "Never say that a Stick or a team exists for a job that nobody in this list does, also when your instructions speak of one: say that nobody does that yet.",
  ].join(" ");
}

export async function teamOfSpace(query: SqlQuery, spaceId: string): Promise<Mate[]> {
  return (await query(
    `SELECT id, name, description, "spawnKey", "userId" FROM bots WHERE "spaceId" = $1 AND "archivedAt" IS NULL ORDER BY "createdAt" ASC, id ASC`,
    [spaceId],
  )) as Mate[];
}

/** What the senior chief of staff reaches, in one line. Undefined: Pulsar didn't say. Pure; tested. */
export function companiesNote(companies: readonly string[] | undefined): string {
  if (!companies) return '[Note from Sticks] Which companies you reach could not be read just now. ask_chief with do "list" says it.';
  return (
    `[Note from Sticks] The companies whose chief of staff you reach with ask_chief: ${companies.map(line).join("; ") || "none yet"}. ` +
    "That is how it stands now, whatever was said earlier in this chat: they are your owner's own, and nobody has to link or switch on anything for it. " +
    "Any question about these companies, their chiefs of staff or what happens there goes to ask_chief first, in whatever words your owner asks. " +
    "When your owner wants something known or done there, send it to that chief at once and say in one line that it went; don't ask whether you should. " +
    "Never send your owner to Other businesses in the app for this: that is for jobs between two companies. " +
    "This chat is the hub, which stands above them and is none of them. Any other company you can't reach: say so only when your owner asks about one."
  );
}

/** What a company's chief of staff hears of the senior one. name: what the owner calls it. Pure; tested. */
export function seniorNote(name: string): string {
  return (
    `[Note from Sticks] Your owner also has a senior chief of staff, ${line(name) || "above all their companies"}, whom you reach with answer_senior_chief, in whatever words your owner speaks of them. ` +
    "Use it at once when your owner wants something told to or asked of them. Use it by yourself, before you bother your owner, when you need to know what goes first or how your owner " +
    "wants it across their companies, or when something here touches another of their companies or can't wait for the morning briefing. " +
    "Answer its messages the same way, with the message's name. Everyday work you settle here, and what needs your owner's yes still needs it."
  );
}

export type TeamNoteDeps = {
  query: SqlQuery;
  /** The senior chief of staff's name, for the chief of staff of a company of its owner; undefined for everybody else. */
  seniorOf: (stick: string) => Promise<string | undefined>;
  /** The names Pulsar gives the senior chief of staff for this person; undefined when it didn't answer. */
  companies: (stick: string, userId: string) => Promise<string[] | undefined>;
  now?: () => number;
};

const KEPT_MS = 5 * 60_000;

/** For sticksRunNotes (patch 0075). */
export class TeamNotes {
  private readonly kept = new Map<string, { until: number; companies: string[] }>();
  constructor(private readonly d: TeamNoteDeps) {}

  private async reached(stick: string, userId: string): Promise<string[] | undefined> {
    const now = this.d.now?.() ?? Date.now();
    const had = this.kept.get(`${stick} ${userId}`);
    if (had && had.until > now) return had.companies;
    const companies = await this.d.companies(stick, userId).catch(() => undefined);
    if (companies) this.kept.set(`${stick} ${userId}`, { until: now + KEPT_MS, companies });
    return companies;
  }

  readonly note = async (r: { botId: string; spaceId: string; userId: string; trigger: string }): Promise<string | undefined> => {
    if (r.trigger === "messaging") return undefined; // somebody in a chat app, who may be anybody
    const team = await teamOfSpace(this.d.query, r.spaceId);
    const note = teamNote(team, r.botId, r.userId);
    const senior = team.find((m) => m.id === r.botId && m.spawnKey === SENIOR_CHIEF_SPAWN_KEY);
    if (!note) return note;
    if (!senior) {
      if (!team.some((m) => m.id === r.botId && m.userId === r.userId)) return note; // staff who write to it hear nothing of another company
      const name = await this.d.seniorOf(r.botId).catch(() => undefined);
      return name === undefined ? note : `${note}\n\n${seniorNote(name)}`;
    }
    // Pulsar says whose companies these are: whoever isn't the platform's owner gets none, and hears nothing of it here.
    const companies = await this.reached(r.botId, r.userId);
    return companies || senior.userId === r.userId ? `${note}\n\n${companiesNote(companies)}` : note;
  };
}
