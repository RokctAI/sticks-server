// The weather line of the morning brief (agent queue item 895). Ray, 2026-12-23: "a stick should work like tenders do,
// system do the work sticks takes the credit"; 2026-12-24: "the morning brief turn text for weather into weather icons";
// 2026-12-26: "Every morning", with the hours on hot days, and "Weather needs to come from senior chief of staff. If no
// senior then chief of staff"; 2026-12-27: "Home too".
//
// - The data is plain code, no model: the weather SDK's api.get_brief_weather answers today's block. The engine adds it as a note to the morning run (patch 0075) and the Stick
//   puts it in the brief as it is; the app draws it as a row of icons in the chat and on Home.
// - Who brings it: the owner's senior chief of staff; a business's own chief of staff only when its owner has no senior
//   one. So an owner with several businesses gets it once.
// - When: the one rule is showWeatherLine(). The senior chief brings it every morning (Ray's pick). A business's chief
//   brings none until its owner turns it on (setWeatherChoice), because other businesses never asked for it.
// - Which town (Ray 2026-12-28: "Take from company address if no address or no town it ask"): the one the owner named, else
//   the one in the business's own company address, which Pulsar looks up. Without either the Stick asks once, in its brief,
//   and keeps the answer with set_duty (weather_town, patch 0149). Another town later goes the same way.
// - A forecast that can't be read is never a guess and never left out without a word: the brief says in one line why. On 28
//   December no town had ever been saved, and the brief just held no weather.
import { BRIEF_WEATHER_TABLE_SQL, WEATHER_TOWN_TABLE_SQL } from "./brief-weather-tables.js";
import { SENIOR_CHIEF_SPAWN_KEY } from "./hub-team.js";
import { BRIEF_NAME } from "./lead-stick.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { ensureTable } from "./pulsar-link.js";

export const BRIEF_WEATHER_CMD = "api.get_brief_weather";
/** The morning runs that carry the line: the brief, or the day plan's own routine where a Stick has no brief. */
export const MORNING_ROUTINES: readonly string[] = [BRIEF_NAME, "Day plan"];
export const WEATHER_CHOICES = ["every_morning", "changes_day", "off"] as const;
export type WeatherChoice = (typeof WEATHER_CHOICES)[number];
export const WEATHER_ICONS = ["sun", "partly_cloudy", "cloudy", "fog", "drizzle", "rain", "thunder"] as const;

export type WeatherBlock = {
  place: string;
  day: string;
  icon: (typeof WEATHER_ICONS)[number];
  top_c: number;
  hot_from?: string;
  hot_to?: string;
  wind_from?: string;
};

/** The one rule on when the line shows. "changes_day": only on a hot, windy or wet day. Pure; tested. */
export function showWeatherLine(choice: WeatherChoice, block: WeatherBlock): boolean {
  if (choice === "every_morning") return true;
  if (choice === "changes_day") return Boolean(block.hot_from || block.wind_from || ["drizzle", "rain", "thunder"].includes(block.icon));
  return false;
}

/** The choice a Stick starts with: the senior chief brings it every morning, a business's chief none. */
export const defaultChoice = (senior: boolean): WeatherChoice => (senior ? "every_morning" : "off");

const HM = /^([01]\d|2[0-4]):[0-5]\d$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The block from api.get_brief_weather, checked, or undefined. Only these fields pass. Pure; tested. */
export function validBlock(answer: unknown): WeatherBlock | undefined {
  const b = (answer && typeof answer === "object" ? (answer as { block?: unknown }).block : undefined) as Record<string, unknown> | undefined;
  if (!b || typeof b !== "object") return undefined;
  const place = typeof b.place === "string" ? b.place.trim().slice(0, 60) : "";
  const icon = WEATHER_ICONS.find((i) => i === b.icon);
  const top = typeof b.top_c === "number" && Number.isFinite(b.top_c) ? Math.round(b.top_c) : undefined;
  if (!place || !icon || top === undefined || typeof b.day !== "string" || !DAY.test(b.day)) return undefined;
  const out: WeatherBlock = { place, day: b.day, icon, top_c: top };
  if (typeof b.hot_from === "string" && typeof b.hot_to === "string" && HM.test(b.hot_from) && HM.test(b.hot_to)) {
    out.hot_from = b.hot_from;
    out.hot_to = b.hot_to;
  }
  if (typeof b.wind_from === "string" && HM.test(b.wind_from)) out.wind_from = b.wind_from;
  return out;
}

/** The note the morning run gets: the block to copy as it is. Pure; tested. */
export function weatherNote(block: WeatherBlock, credit = ""): string {
  const fence = ["```weather", JSON.stringify(block), "```"].join("\n");
  return [
    "Today's weather for the brief, from the weather service (not from you). Put this block in your brief exactly as it",
    "is, on its own lines straight after your first line; the app draws it as a row of icons. Don't change it, don't",
    "repeat it in words, and say nothing else about the weather unless it changes today's work (an outdoor booking, a",
    "delivery). If the brief is not for the owner, leave it out.",
    fence,
    // The weather service asks for its name wherever its weather is shown (Pulsar's answer carries the words).
    ...(credit ? [`Straight under the block, on a line of its own, put these words as they are: ${credit}`] : []),
  ].join("\n");
}

/** A name from somebody's address as it may stand in a note: one short line of plain text. */
const plain = (name: unknown, most = 60): string => (typeof name === "string" ? name.replace(/[^\p{L}\p{M}\p{N} .,'()-]+/gu, " ").replace(/\s+/g, " ").trim().slice(0, most) : "");

const NO_FORECAST = "the weather service gave no forecast";
const NO_ANSWER = "our own server gave no answer";

/** The note of a morning whose forecast could not be read: the brief says so, and why. Pure; tested. */
export function noForecastNote(town?: string, why: string = NO_FORECAST): string {
  const where = plain(town) && ` for ${plain(town)}`;
  return [
    `Today's weather${where} is missing: ${why} this morning. Say so in your brief in one plain line, such as`,
    `"I couldn't read today's weather${where}: ${why}." Don't guess the weather and say nothing else about it. If the brief`,
    "is not for the owner, leave this out.",
  ].join("\n");
}

/** The note of the one morning on which the Stick asks which town to use. Pure; tested. */
export function askTownNote(unknownTown?: string): string {
  const name = plain(unknownTown);
  return [
    name ? `Today's weather is missing: no town called "${name}" was found.` : "Today's weather is missing: this business has no company address with a town in it.",
    `End your brief with one question on its own line: "${name ? `I couldn't find ${name}. ` : ""}Which town should I use for the weather?" Ask it only this`,
    "once and don't guess a town. When your owner names one, today or on any other day, call set_duty with weather_town and say in",
    "one short line which town you will use. If the brief is not for the owner, leave this out.",
  ].join("\n");
}

export async function ensureBriefWeatherTable(query: SqlQuery): Promise<void> {
  await ensureTable(query, BRIEF_WEATHER_TABLE_SQL);
  await ensureTable(query, WEATHER_TOWN_TABLE_SQL);
}

/**
 * Whether this Stick brings the weather: true for a senior chief of staff (senior), for a business's chief only when
 * its owner has no senior chief of staff; undefined otherwise. `isChief` tells a business's chief (business-chiefs.ts).
 */
export async function bringsWeather(
  query: SqlQuery,
  botId: string,
  isChief: (botId: string) => Promise<boolean>,
): Promise<{ senior: boolean } | undefined> {
  const [bot] = (await query(`SELECT "spawnKey" AS key, "userId" FROM bots WHERE id = $1 AND "archivedAt" IS NULL`, [botId])) as Array<{ key: string | null; userId: string }>;
  if (!bot) return undefined;
  if (bot.key === SENIOR_CHIEF_SPAWN_KEY) return { senior: true };
  if (!(await isChief(botId))) return undefined;
  const senior = (await query(
    `SELECT 1 FROM bots b JOIN space_members m ON m."spaceId" = b."spaceId" AND m."userId" = $1
      WHERE b."spawnKey" = $2 AND b."archivedAt" IS NULL LIMIT 1`,
    [bot.userId, SENIOR_CHIEF_SPAWN_KEY],
  )) as unknown[];
  return senior.length ? undefined : { senior: false };
}

export async function weatherChoice(query: SqlQuery, botId: string, senior: boolean): Promise<WeatherChoice> {
  await ensureBriefWeatherTable(query);
  const [row] = (await query(`SELECT choice FROM sticks_brief_weather WHERE bot_id = $1`, [botId])) as Array<{ choice: string }>;
  return WEATHER_CHOICES.find((c) => c === row?.choice) ?? defaultChoice(senior);
}

/** The owner's choice for this Stick's brief: every morning, only when it changes the day, or off. */
export async function setWeatherChoice(query: SqlQuery, botId: string, choice: WeatherChoice, now: Date = new Date()): Promise<void> {
  await ensureBriefWeatherTable(query);
  await query(
    `INSERT INTO sticks_brief_weather (bot_id, choice, updated_at) VALUES ($1, $2, $3)
     ON CONFLICT (bot_id) DO UPDATE SET choice = EXCLUDED.choice, updated_at = EXCLUDED.updated_at`,
    [botId, choice, now],
  );
}

export type BriefWeatherDeps = {
  query: SqlQuery;
  /** Whether this Stick is a business's chief of staff (business-chiefs.ts). */
  isChief: (botId: string) => Promise<boolean>;
  /** One Pulsar cmd as this Stick. */
  pulsar: (botId: string, cmd: string, payload: Record<string, unknown>) => Promise<unknown>;
};

/** For sticksRunNotes (patch 0075): the weather note for a morning run of the Stick that brings it, else nothing. */
export async function briefWeatherForRun(deps: BriefWeatherDeps, run: { runId: string; botId: string; trigger: string }): Promise<string | undefined> {
  if (run.trigger !== "routine") return undefined;
  const [r] = (await deps.query(`SELECT ro.name FROM runs r JOIN routines ro ON ro.id = r."routineId" WHERE r.id = $1`, [run.runId])) as Array<{ name: string }>;
  if (!r || !MORNING_ROUTINES.includes(r.name)) return undefined;
  const who = await bringsWeather(deps.query, run.botId, deps.isChief);
  if (!who) return undefined;
  const choice = await weatherChoice(deps.query, run.botId, who.senior);
  if (choice === "off") return undefined;
  const kept = await weatherTown(deps.query, run.botId);
  let answer: unknown;
  try {
    answer = await deps.pulsar(run.botId, BRIEF_WEATHER_CMD, kept.town ? { place: kept.town } : {});
  } catch {
    answer = undefined;
  }
  const block = validBlock(answer);
  if (block) return showWeatherLine(choice, block) ? weatherNote(block, plain((answer as { credit?: unknown }).credit, 120)) : undefined;
  const { reason, town } = (answer && typeof answer === "object" ? answer : {}) as { reason?: unknown; town?: unknown };
  if (reason === "no_town" || reason === "town_not_found") {
    // Asked once: the next mornings go without the line until a town is named, unless the brief that asked never came out.
    if (kept.asked && kept.askedRun !== run.runId) return undefined;
    await deps.query(
      `INSERT INTO sticks_weather_town (org_id, asked_run) VALUES ($1, $2)
       ON CONFLICT (org_id) DO UPDATE SET asked_run = EXCLUDED.asked_run, updated_at = now()`,
      [kept.org, run.runId],
    );
    return askTownNote(reason === "town_not_found" && typeof town === "string" ? town : undefined);
  }
  // "Only when it changes the day" says nothing on a day it can't tell.
  return choice === "every_morning" ? noForecastNote(typeof town === "string" ? town : (kept.town ?? undefined), reason === "no_forecast" ? NO_FORECAST : NO_ANSWER) : undefined;
}

type KeptTown = { org: string; town: string | null; askedRun: string | null; asked: boolean };

/** What a business's row says: the town its owner named, and whether the question has reached them. */
async function weatherTown(query: SqlQuery, botId: string): Promise<KeptTown> {
  await ensureBriefWeatherTable(query);
  const [row] = (await query(
    `SELECT s."organizationId" AS org, w.town, w.asked_run, r.status FROM bots b JOIN spaces s ON s.id = b."spaceId"
       LEFT JOIN sticks_weather_town w ON w.org_id = s."organizationId" LEFT JOIN runs r ON r.id = w.asked_run WHERE b.id = $1`,
    [botId],
  )) as Array<{ org: string; town: string | null; asked_run: string | null; status: string | null }>;
  if (!row) throw new Error("weather: unknown Stick");
  return { org: row.org, town: row.town, askedRun: row.asked_run, asked: row.asked_run !== null && row.status !== "failed" && row.status !== "cancelled" };
}

/**
 * The town an owner named in the chat (set_duty weather_town): looked up first, so that a name nobody knows is asked about
 * at once and not the next morning. An empty name goes back to the company address. When Pulsar can't be asked it is kept
 * as said.
 */
export async function sayWeatherTown(deps: BriefWeatherDeps, botId: string, said: string): Promise<{ town: string | null; in_brief: boolean } | { error: string }> {
  const name = said.replace(/\s+/g, " ").trim();
  if (name.length > 80) return { error: "weather_town is the name of a town, such as Polokwane, or Harare, Zimbabwe" };
  const who = await bringsWeather(deps.query, botId, deps.isChief);
  if (!who) return { error: "You don't bring the weather: your owner's chief of staff does, the senior one where there is one. Tell your owner to name the town there." };
  let town: string | null = name || null;
  if (name) {
    const answer = (await deps.pulsar(botId, BRIEF_WEATHER_CMD, { place: name }).catch(() => undefined)) as { reason?: unknown; town?: unknown } | undefined;
    if (answer?.reason === "town_not_found") return { error: `No town called "${plain(name)}" was found. Ask for the nearest bigger town, or the town with its country.` };
    if (typeof answer?.town === "string" && answer.town.trim()) town = answer.town.trim().slice(0, 120);
  }
  const { org } = await weatherTown(deps.query, botId);
  await deps.query(
    `INSERT INTO sticks_weather_town (org_id, town) VALUES ($1, $2)
     ON CONFLICT (org_id) DO UPDATE SET town = EXCLUDED.town, asked_run = NULL, updated_at = now()`,
    [org, town],
  );
  return { town, in_brief: (await weatherChoice(deps.query, botId, who.senior)) !== "off" };
}
