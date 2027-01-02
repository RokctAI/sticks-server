// Every Stick gets the training for its job (queue item 328). The role block (role-training.ts) and the company's
// country (company-locale.ts) were added only by an account route that nothing called, so a hired Stick had neither.
// This pass, run with the 15-minute pass, trains each Stick however it was hired: kept from onboarding as chief of
// staff, made by the chief of staff or HR with spawn_bot, picked in the app, or made by the server.
//
// Which training: the roles the business gave the Stick in Pulsar when there are any; else its job title, the first
// line of its description. Every account the engine asks for holds only the "Stick" account role, which is not a job,
// so for most Sticks the title decides. A title we have no pack for gets the expert stance and the country line.
// A changed title, country or pack changes the block on the next pass.
//
// Sticks made before this pass first ran are left as they are until STICKS_TRAIN_EARLIER_STICKS=1: it rewrites the
// instructions of Sticks people already work with, so it is the owner's own step.
import { BOARD_SPAWN_PREFIX } from "./boards.js";
import { countryCode, DEFAULT_TIME_ZONE, type Locale, LOCALE_TABLE_SQL, readLocale, saveLocale } from "./company-locale.js";
import { COMPANY_TEMPLATES } from "./company-templates.generated.js";
import { hiringKind } from "./hiring.js";
import { LESSON_HOST_SPAWN_PREFIX } from "./lesson-host.js";
import { ONBOARDING_SPAWN_KEY } from "./onboarding-stick.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { ensureTable, pulsarCall, targetForOrg } from "./pulsar-link.js";
import { ROLE_PACKS } from "./role-packs.generated.js";
import { applyRoleTraining, ROLE_START } from "./role-training.js";
import type { AccountCall } from "./stick-account-ensure.js";
import { PRIVATE_SPAWN_PREFIX } from "./private-stick-key.js";

/** The first pass's time; a Stick made before it counts as an earlier one. */
export const TRAINING_START_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_role_training_start (
  one boolean PRIMARY KEY DEFAULT true CHECK (one),
  since timestamp(3) NOT NULL
)`;

/** What a chief of staff does in most company templates: runs the plan and the team's work. */
export const CHIEF_ROLE = "Projects Manager";

/** Job titles that are neither a standard role nor in a company template: the app's own (Secretary, Sales) and
 * common words for a role we have a pack for. */
const OTHER_TITLES: Record<string, string> = {
  secretary: "Company User",
  "personal assistant": "Company User",
  receptionist: "Company User",
  sales: "Sales User",
  salesperson: "Sales User",
  accountant: "Accounts Manager",
  "human resources": "HR Manager",
  payroll: "HR Manager",
  recruiter: "HR User",
  buyer: "Purchase User",
  procurement: "Purchase User",
  storekeeper: "Stock User",
  "stock controller": "Stock User",
  driver: "Delivery User",
  dispatcher: "Delivery Manager",
  "project manager": "Projects Manager",
  marketing: "Website Manager",
  technician: "Maintenance User",
};

/** Lower-case job title to role pack. A standard role's own name wins over a template's title. */
export const TITLE_ROLES: ReadonlyMap<string, string> = new Map<string, string>([
  ...Object.entries(OTHER_TITLES),
  ...COMPANY_TEMPLATES.flatMap((t) => t.team.slice(1).map((r) => [r.title.toLowerCase(), r.role] as const)),
  ...Object.keys(ROLE_PACKS).filter((r) => r !== "Stick").map((r) => [r.toLowerCase(), r] as const),
]);

const MAX_TITLE = 60;
/** A longer first line is a sentence about the Stick, not a title with a word or two around it. */
const MAX_TITLE_WORDS = 5;

/** The job title in a Stick's description: its first line, up to the first bracket, colon, comma, dash or stop. */
export function jobTitle(description: string | null | undefined): string {
  const line = (description ?? "").trim().split("\n")[0] ?? "";
  return (line.split(/[(:,;|·<]|\s[-–—]\s|\.(?:\s|$)/)[0] ?? "").replace(/\s+/g, " ").trim();
}

/** The role pack for a job title: the title itself, else the longest known title inside it ("Senior bookkeeper"). */
export function roleForTitle(title: string): string | undefined {
  const words = title.toLowerCase().split(" ").filter(Boolean);
  if (!words.length || words.length > MAX_TITLE_WORDS) return undefined;
  for (let size = words.length; size > 0; size--) {
    for (let at = 0; at + size <= words.length; at++) {
      const role = TITLE_ROLES.get(words.slice(at, at + size).join(" "));
      if (role) return role;
    }
  }
  return undefined;
}

const rolesOfTitle = (title: string): string[] => {
  const role = roleForTitle(title);
  if (role) return [role];
  return title && title.length <= MAX_TITLE ? [title] : [];
};

/** The roles a Stick is trained for: those given in Pulsar, else by its job (a chief of staff's second job too). */
export function trainingRoles(stick: { spawnKey: string | null; description: string | null }, given: string[] = []): string[] {
  if (given.length) return given;
  if (hiringKind(stick) !== "chief") return rolesOfTitle(jobTitle(stick.description));
  // The app keeps the second job after the title: "Chief of Staff · Cashier".
  const line = (stick.description ?? "").split("\n")[0] ?? "";
  const second = line.includes("·") ? rolesOfTitle(jobTitle(line.slice(line.indexOf("·") + 1))) : [];
  return [...new Set([CHIEF_ROLE, ...second])];
}

/** Onboarding and lesson Sticks have fixed instructions and tools; board seats live for one sitting. */
const untrained = (spawnKey: string | null): boolean =>
  [ONBOARDING_SPAWN_KEY, LESSON_HOST_SPAWN_PREFIX, BOARD_SPAWN_PREFIX, PRIVATE_SPAWN_PREFIX].some((p) => (spawnKey ?? "").startsWith(p));

type Row = { id: string; org: string; spawnKey: string | null; description: string | null; earlier: boolean; trained: boolean };
type Facts = { roles: Record<string, string[]>; locale?: Locale };

const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

/** Pulsar's /sticks/training answer (core pulsar/engine_socket.py), checked. */
export function factsFrom(answer: Record<string, unknown>): Facts {
  const roles: Record<string, string[]> = {};
  for (const [stick, held] of Object.entries((answer.roles ?? {}) as Record<string, unknown>)) {
    if (Array.isArray(held)) roles[stick] = held.filter((r): r is string => typeof r === "string" && r.trim() !== "");
  }
  const company = (answer.company ?? {}) as Record<string, unknown>;
  const countryName = text(company.country);
  const country = countryCode(countryName);
  return {
    roles,
    locale: { country, countryName, currency: text(company.currency), timeZone: text(company.time_zone) ?? (country ? (DEFAULT_TIME_ZONE[country] ?? null) : null) },
  };
}

export type TrainingPass = {
  /** Sticks whose instructions changed. */
  trained: string[];
  /** Earlier Sticks without training, left alone because the switch is off. */
  waiting: string[];
};

/** Whether Sticks made before the first pass are trained too (STICKS_TRAIN_EARLIER_STICKS=1). */
export const trainEarlierOn = (env: NodeJS.ProcessEnv = process.env): boolean => (env.STICKS_TRAIN_EARLIER_STICKS ?? "").trim() === "1";

/** One pass over every Stick, or over the one whose job just changed. A business whose Pulsar does not answer is tried again on the next pass. */
export async function ensureRoleTraining(
  query: SqlQuery,
  secret: string,
  opts: { earlier?: boolean; only?: string; call?: AccountCall; log?: (msg: string, f: Record<string, unknown>) => void; now?: Date } = {},
): Promise<TrainingPass> {
  const send: AccountCall = opts.call ?? ((target, body) => pulsarCall(target, "/sticks/training", secret, body, 15_000));
  const log = opts.log ?? (() => {});
  await ensureTable(query, LOCALE_TABLE_SQL);
  await ensureTable(query, TRAINING_START_TABLE_SQL);
  await query(`INSERT INTO sticks_role_training_start (since) VALUES ($1) ON CONFLICT (one) DO NOTHING`, [opts.now ?? new Date()]);
  const rows = (await query(
    `SELECT b.id, s."organizationId" AS org, b."spawnKey", b.description, b."createdAt" < t.since AS earlier,
            position($1 in COALESCE(b.instructions, '')) > 0 AS trained
       FROM bots b JOIN spaces s ON s.id = b."spaceId" CROSS JOIN sticks_role_training_start t
      WHERE b."archivedAt" IS NULL${opts.only ? " AND b.id = $2" : ""} ORDER BY b."createdAt" ASC`,
    [ROLE_START, ...(opts.only ? [opts.only] : [])],
  )) as Row[];
  const out: TrainingPass = { trained: [], waiting: [] };
  const byOrg = new Map<string, Row[]>();
  for (const row of rows) {
    if (untrained(row.spawnKey)) continue;
    if (row.earlier && !row.trained && !opts.earlier) {
      out.waiting.push(row.id);
      continue;
    }
    byOrg.set(row.org, [...(byOrg.get(row.org) ?? []), row]);
  }
  for (const [org, sticks] of byOrg) {
    let facts: Facts = { roles: {} };
    const target = await targetForOrg(query, org);
    if (target) {
      try {
        const answer = await send(target, { sticks: sticks.map((s) => s.id) });
        if (answer.ok !== true) throw new Error(String(answer.reason ?? "unknown"));
        facts = factsFrom(answer);
      } catch (error) {
        log("role training waits: no answer from Pulsar", { org, error: String(error) });
        continue;
      }
    }
    for (const stick of sticks) {
      // Without a Pulsar of its own a business has no country on record; a Stick keeps what was last read for it.
      const held = await readLocale(query, stick.id);
      const locale = facts.locale ?? held;
      if (facts.locale && !sameLocale(held, locale)) await saveLocale(query, stick.id, locale);
      const outcome = await applyRoleTraining(query, stick.id, trainingRoles(stick, facts.roles[stick.id]), locale);
      if (outcome === "applied") out.trained.push(stick.id);
      else if (outcome === "too_long") log("role training left out: the Stick's instructions are too long", { stick: stick.id });
    }
  }
  return out;
}

const sameLocale = (a: Locale, b: Locale): boolean =>
  a.country === b.country && a.countryName === b.countryName && a.currency === b.currency && a.timeZone === b.timeZone;
