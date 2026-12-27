// The weather line of the morning brief (agent queue item 895). Ray, 2026-12-23: "a stick should work like tenders do,
// system do the work sticks takes the credit"; 2026-12-24: "the morning brief turn text for weather into weather icons";
// 2026-12-26: "Every morning", with the hours on hot days, and "Weather needs to come from senior chief of staff. If no
// senior then chief of staff"; 2026-12-27: "Home too".
//
// - The data is plain code, no model: the weather SDK's api.get_brief_weather answers today's block for the town in the
//   business's settings (the hub's is Musina). The engine adds it as a note to the morning run (patch 0075) and the Stick
//   puts it in the brief as it is; the app draws it as a row of icons in the chat and on Home.
// - Who brings it: the owner's senior chief of staff; a business's own chief of staff only when its owner has no senior
//   one. So an owner with several businesses gets it once.
// - When: the one rule is showWeatherLine(). The senior chief brings it every morning (Ray's pick). A business's chief
//   brings none until its owner turns it on (setWeatherChoice), because other businesses never asked for it.
// - A forecast that can't be read gives no note and so no line: never a guess.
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

export const BRIEF_WEATHER_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_brief_weather (
  bot_id text PRIMARY KEY,
  choice text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
)`;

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
export function weatherNote(block: WeatherBlock): string {
  const fence = ["```weather", JSON.stringify(block), "```"].join("\n");
  return [
    "Today's weather for the brief, from the weather service (not from you). Put this block in your brief exactly as it",
    "is, on its own lines straight after your first line; the app draws it as a row of icons. Don't change it, don't",
    "repeat it in words, and say nothing else about the weather unless it changes today's work (an outdoor booking, a",
    "delivery). If the brief is not for the owner, leave it out.",
    fence,
  ].join("\n");
}

export async function ensureBriefWeatherTable(query: SqlQuery): Promise<void> {
  await ensureTable(query, BRIEF_WEATHER_TABLE_SQL);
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
  let block: WeatherBlock | undefined;
  try {
    block = validBlock(await deps.pulsar(run.botId, BRIEF_WEATHER_CMD, {}));
  } catch {
    return undefined; // no forecast, no line
  }
  return block && showWeatherLine(choice, block) ? weatherNote(block) : undefined;
}
