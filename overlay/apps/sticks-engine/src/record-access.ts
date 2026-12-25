// What a new Stick may open, and the owner's yes to it (queue item 332, Ray 2026-12-22). Every Stick's Pulsar account
// had the same small set of rights whatever its job. Now a new Stick opens none of the business's records until the
// business's owner says yes to the ones its job needs, however it was hired: in the app, by the chief of staff, by the
// HR Stick, or kept as chief of staff from sign-up. Until then it can talk, plan and read the company's Plan On A Page.
//
// - The job title decides what is asked for (JOBS below, by the same roles as the training, stick-training.ts). A job
//   we do not know asks for nothing; when its work needs a group of records, the owner is asked for that group.
// - The question is one card in the new Stick's own chat, posted by plain code like the refund cards. The app's setup
//   screen shows the same list, so an owner who hires there has said yes there and gets no card (allowAtHire).
// - Only the business's owner answers. Pulsar checks that again and holds the rights (core pulsar/stick_access.py);
//   this engine refuses first, so the Stick is told why in words it can pass on.
// - Not now opens nothing. The card comes back only when the Stick's work needs those records, a day later at the soonest.
// - A new job title is a new question: what the new job does not need is taken away, what it adds is asked for.
//
// Sticks hired before this was switched on are asked about too, one card each (queue item 432, Ray 2026-12-25: "Yes, with
// the card"). Until the owner says yes, and after a "Not now", they keep what they open today; a yes gives them their job's
// records in its place. One whose job we do not know is not asked about and stays as it is.
//
// Kept as they are: the Sticks the platform makes with a set-up of their own (the hub's team, onboarding, board seats,
// Market watch, the owner's PA, lesson hosts).
// Off until STICKS_ACCESS_APPROVAL=1.
import { ACCESS_START_TABLE_SQL, ACCESS_TABLE_SQL } from "./record-access-tables.js";
import { effectiveKind } from "./hiring.js";
import { HUB_TEAM_SPACE_TABLE_SQL } from "./hub-team.js";
import { LESSON_HOST_SPAWN_PREFIX } from "./lesson-host.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { PULSAR_AREAS, pluginName } from "./pulsar-plugin-docs.js";
import { ensureTable, pulsarCall, targetForOrg } from "./pulsar-link.js";
import { holdsOrgAdminRole, pulsarNameOf } from "./stick-access.js";
import type { AccountCall } from "./stick-account-ensure.js";
import { jobTitle, roleForTitle } from "./stick-training.js";
import type { Lead, PostedAsk } from "./tender-asks.js";

export type Level = "look" | "change";
/** The groups an owner knows by one name. Record types come from the Pulsar tools' areas; `name` is what the card says. */
const GROUP_AREAS = {
  customers: { area: "crm", name: "customers, contacts and leads" },
  sales: { area: "selling", name: "quotes and sales orders" },
  invoices: { area: "accounts", name: "invoices and payments" },
  stock: { area: "stock", name: "stock and deliveries" },
  staff: { area: "hr", name: "staff records, leave and attendance" },
  projects: { area: "projects", name: "projects, tasks and time sheets" },
  making: { area: "manufacturing", name: "production and equipment" },
  maintenance: { area: "maintenance", name: "maintenance and warranty claims" },
  quality: { area: "quality", name: "quality checks" },
} as const;
export type Group = keyof typeof GROUP_AREAS;
export type Access = Partial<Record<Group, Level>>;
export const GROUPS = Object.keys(GROUP_AREAS) as Group[];

const GROUP_OF: ReadonlyMap<string, Group> = new Map(
  // Customers are in the selling area too; the first group that lists a record type keeps it.
  [...GROUPS].reverse().flatMap((g) => PULSAR_AREAS[GROUP_AREAS[g].area]!.doctypes.map((d) => [d, g] as const)),
);
/** The group a record type belongs to; undefined for the Plan On A Page, which every Stick reads. */
export const groupOf = (doctype: string): Group | undefined => GROUP_OF.get(doctype);
export const recordTypesOf = (group: Group): string[] => [...GROUP_OF].filter(([, g]) => g === group).map(([d]) => d);

// ---- what each job needs ------------------------------------------------------------------------

const BOOKS: Access = { invoices: "change", customers: "look", sales: "look" };
const SALES: Access = { customers: "change", sales: "change", invoices: "look", stock: "look" };
const SHOP: Access = { customers: "change", sales: "change", stock: "change", invoices: "look" };
const BUYING: Access = { stock: "change", invoices: "look" };
const STORES: Access = { stock: "change", sales: "look" };
const PEOPLE: Access = { staff: "change" };
const UPKEEP: Access = { maintenance: "change", customers: "look", stock: "look" };

/** By the role a job title is trained for (roles/*.md). Staff records are for the people jobs only. */
export const JOBS: Readonly<Record<string, Access>> = {
  "Accounts User": BOOKS,
  "Accounts Manager": { ...BOOKS, stock: "look", projects: "look" },
  Auditor: { invoices: "look", sales: "look", customers: "look", stock: "look" },
  "Sales User": SALES,
  "Sales Manager": SALES,
  "Sales Master Manager": SALES,
  Seller: SHOP,
  "Shop Manager": SHOP,
  "Purchase User": BUYING,
  "Purchase Manager": BUYING,
  "Purchase Master Manager": BUYING,
  "Stock User": STORES,
  "Stock Manager": STORES,
  "Item Manager": STORES,
  "Delivery User": { stock: "look", sales: "look", customers: "look" },
  "Delivery Manager": { stock: "change", sales: "look", customers: "look" },
  "HR User": PEOPLE,
  "HR Manager": PEOPLE,
  "Projects User": { projects: "change" },
  "Projects Manager": { projects: "change", customers: "look" },
  "Manufacturing User": { making: "change", stock: "look" },
  "Manufacturing Manager": { making: "change", stock: "look" },
  "Maintenance User": UPKEEP,
  "Maintenance Manager": UPKEEP,
  "Quality Manager": { quality: "change", stock: "look", making: "look" },
  "Website Manager": { customers: "change" },
  "Company User": { customers: "change", projects: "look" },
  Viewer: { customers: "look", sales: "look", stock: "look", projects: "look" },
  // Jobs that work with no business records of this kind.
  Employee: {},
  "Employee Self Service": {},
  "Sticks Admin": {},
  "System Manager": {},
};
/** The chief of staff runs the work and covers for jobs nobody holds yet; it never opens staff records. */
export const CHIEF: Access = { projects: "change", customers: "change", sales: "look", invoices: "look", stock: "look" };

const RANK = { look: 1, change: 2 } as const;
const rank = (l: Level | undefined) => (l ? RANK[l] : 0);
const build = (level: (g: Group) => Level | undefined): Access =>
  Object.fromEntries(GROUPS.flatMap((g) => (level(g) ? [[g, level(g)!]] : []))) as Access;
/** Everything in either, at the wider level. */
export const join = (a: Access, b: Access): Access => build((g) => (rank(a[g]) >= rank(b[g]) ? a[g] : b[g]));
/** What both allow, at the narrower level. */
export const meet = (a: Access, b: Access): Access => build((g) => (rank(a[g]) <= rank(b[g]) ? a[g] : b[g]));
/** What `need` has beyond `have`. */
export const beyond = (need: Access, have: Access): Access => build((g) => (rank(need[g]) > rank(have[g]) ? need[g] : undefined));
export const same = (a: Access, b: Access): boolean => GROUPS.every((g) => a[g] === b[g]);
const none = (a: Access): boolean => GROUPS.every((g) => !a[g]);

/** {group: level} from anything; whatever is not a known group and level is left out. */
export function readAccess(v: unknown): Access {
  const raw = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  return build((g) => (raw[g] === "look" || raw[g] === "change" ? raw[g] : undefined));
}

export type Job = {
  spawnKey: string | null;
  description: string | null;
  parentBotId: string | null;
  parent?: { spawnKey: string | null; description: string | null };
};

const byTitle = (title: string): Access | undefined => {
  const role = roleForTitle(title);
  return role === undefined ? undefined : (JOBS[role] ?? {});
};

/** What a Stick's job needs; undefined for a job we do not know. Pure; tested. */
export function jobAccess(job: Job): Access | undefined {
  const kind = effectiveKind(job, job.parent);
  if (kind === "hr") return PEOPLE;
  if (kind !== "chief") return byTitle(jobTitle(job.description));
  // The app keeps the second job after the title: "Chief of Staff · Cashier".
  const line = (job.description ?? "").split("\n")[0] ?? "";
  const second = line.includes("·") ? byTitle(jobTitle(line.slice(line.indexOf("·") + 1))) : undefined;
  return join(CHIEF, second ?? {});
}

/** Sticks the platform makes with a set-up of their own. One made by another Stick is always hired. Pure; tested. */
export function ownSetUp(stick: { spawnKey: string | null; parentBotId: string | null; hubTeam: boolean }): boolean {
  if (stick.hubTeam) return true;
  const key = stick.spawnKey ?? "";
  return !stick.parentBotId && (key.startsWith("sticks-") || key.startsWith(LESSON_HOST_SPAWN_PREFIX));
}

/** Leaves out the groups the business's plan has no part for. */
export function inPlan(access: Access, allowed: (plugin: string) => boolean): Access {
  const on = (g: Group) => allowed(pluginName(GROUP_AREAS[g].area)) || (g === "customers" && allowed(pluginName("selling")));
  return build((g) => (access[g] && on(g) ? access[g] : undefined));
}

// ---- words ----------------------------------------------------------------------------------------

export const ACCESS_ACTIONS = [
  { id: "open_records", label: "Yes, open these" },
  { id: "not_now", label: "Not now" },
] as const;
export const ACCESS_TASK = "What this Stick may open (posted without a model turn)";

const list = (access: Access, level: Level) => GROUPS.filter((g) => access[g] === level).map((g) => GROUP_AREAS[g].name);

/** The card: the words any app shows, and the same facts for the app that draws them as a list. Pure; tested. */
export function accessCard(name: string, job: string, access: Access, earlier = false): { text: string; detail: string } {
  const change = list(access, "change");
  const look = list(access, "look");
  const text = [
    `May ${name}${job ? ` (${job})` : ""} open these records?`,
    ...(change.length ? [`Look at and change: ${change.join("; ")}.`] : []),
    ...(look.length ? [`Look at only: ${look.join("; ")}.`] : []),
    earlier ? `Until you say yes, nothing changes for ${name}. After it, ${name} opens these records only.` : `Until you say yes, ${name} can't open them.`,
  ].join("\n");
  return { text, detail: JSON.stringify({ record_access: { name, job, access: itemsOf(access), ...(earlier ? { earlier } : {}) } }) };
}

/** The list the app draws, in one order everywhere. */
export const itemsOf = (access: Access): Array<{ group: Group; level: Level }> =>
  GROUPS.flatMap((g) => (access[g] ? [{ group: g, level: access[g]! }] : []));

const heading = (g: Group) => GROUP_AREAS[g].name;
export const refusals = {
  waiting: (g: Group) =>
    `Nothing was opened or saved. Your business's owner has not said yet whether you may open ${heading(g)}: the question is on a card ` +
    "in your chat. Tell the person that in one line, and carry on with what you can do without it.",
  declined: (g: Group) =>
    `Nothing was opened or saved. Your business's owner said not now to ${heading(g)}. Say in one line what you could not do without it, ` +
    "and do not try another way.",
  notYourJob: (g: Group) =>
    `Nothing was opened or saved. Your job does not include ${heading(g)}. Ask the Stick whose job it is, or the chief of staff.`,
};

// ---- state ------------------------------------------------------------------------------------------

/** A declined group is asked for again at the soonest this long after the no, and only when the Stick needs it. */
export const ASK_AGAIN_MS = 24 * 60 * 60_000;
/** The setup screen's yes comes right after the Stick is made; the card waits this long for it. */
export const CARD_AFTER_MS = 60_000;
export const ACCESS_EVERY_MS = 60_000;

/** Whether new Sticks wait for the owner's yes (STICKS_ACCESS_APPROVAL=1). */
export const accessApprovalOn = (env: NodeJS.ProcessEnv = process.env): boolean => (env.STICKS_ACCESS_APPROVAL ?? "").trim() === "1";

export type AccessRow = Job & {
  id: string;
  spaceId: string;
  userId: string;
  org: string;
  name: string;
  createdAt: Date;
  hubTeam: boolean;
  /** Hired before the approval was switched on, and its owner has not said yes yet: it keeps the rights it was made with. */
  earlier: boolean;
  granted: Access;
  approvedBy: string | null;
  declined: Access;
  declinedAt: Date | null;
  wanted: Access;
  /** The open card's list; undefined when no card is open. */
  asked?: Access;
  runId: string | null;
  messageId: string | null;
  /** What Pulsar was last told; undefined before the first time. */
  synced?: Access;
};

async function ensureTables(query: SqlQuery): Promise<void> {
  await ensureTable(query, HUB_TEAM_SPACE_TABLE_SQL);
  await ensureTable(query, ACCESS_START_TABLE_SQL);
  await ensureTable(query, ACCESS_TABLE_SQL);
}

/** Notes when the approval was first switched on. Safe to repeat. */
export async function startAccessApproval(query: SqlQuery, now: Date = new Date()): Promise<void> {
  await ensureTables(query);
  await query(`INSERT INTO sticks_record_access_start (since) VALUES ($1) ON CONFLICT (one) DO NOTHING`, [now]);
}

const parsed = (v: unknown): Access => readAccess(typeof v === "string" ? JSON.parse(v) : v);

/** The Sticks whose owner is asked: every one but those with a set-up of their own. */
async function askedAbout(query: SqlQuery, only?: string): Promise<AccessRow[]> {
  await ensureTables(query);
  const rows = (await query(
    `SELECT b.id, b."spaceId", b."userId", s."organizationId" AS org, b.name, b.description, b."spawnKey", b."parentBotId", b."createdAt",
            p."spawnKey" AS "parentKey", p.description AS "parentDescription", (h.space_id IS NOT NULL) AS hub,
            (b."createdAt" < st.since AND a.approved_by IS NULL) AS earlier,
            a.granted, a.approved_by, a.declined, a.declined_at, a.wanted, a.asked, a.run_id, a.message_id, a.synced
       FROM bots b JOIN spaces s ON s.id = b."spaceId" CROSS JOIN sticks_record_access_start st
       LEFT JOIN bots p ON p.id = b."parentBotId"
       LEFT JOIN sticks_hub_team_space h ON h.space_id = b."spaceId"
       LEFT JOIN sticks_record_access a ON a.bot_id = b.id
      WHERE b."archivedAt" IS NULL AND ($1::text IS NULL OR b.id = $1)
      ORDER BY b."createdAt" ASC`,
    [only ?? null],
  )) as Array<Record<string, unknown>>;
  return rows
    .map((r): AccessRow => ({
      id: r.id as string,
      spaceId: r.spaceId as string,
      userId: r.userId as string,
      org: r.org as string,
      name: r.name as string,
      description: (r.description as string) ?? null,
      spawnKey: (r.spawnKey as string) ?? null,
      parentBotId: (r.parentBotId as string) ?? null,
      ...(r.parentBotId ? { parent: { spawnKey: (r.parentKey as string) ?? null, description: (r.parentDescription as string) ?? null } } : {}),
      createdAt: new Date(r.createdAt as string),
      hubTeam: r.hub === true,
      earlier: r.earlier === true,
      granted: parsed(r.granted),
      approvedBy: (r.approved_by as string) ?? null,
      declined: parsed(r.declined),
      declinedAt: r.declined_at ? new Date(r.declined_at as string) : null,
      wanted: parsed(r.wanted),
      ...(r.asked ? { asked: parsed(r.asked) } : {}),
      runId: (r.run_id as string) ?? null,
      messageId: (r.message_id as string) ?? null,
      ...(r.synced ? { synced: parsed(r.synced) } : {}),
    }))
    .filter((r) => !ownSetUp(r));
}

/** Whether this Stick's account is made with nothing open (stick-account-ensure.ts). */
export const waitsForOwner = async (query: SqlQuery, stick: string): Promise<boolean> => (await askedAbout(query, stick)).some((r) => !r.earlier);

/** What a Stick hired earlier opens in Pulsar (core stick_accounts.py DEFAULT_RIGHTS). */
const OPENS_TODAY: Readonly<Record<string, Level>> = { Contact: "change", Lead: "change", Customer: "change", Quotation: "look", "Sales Invoice": "look" };

/** What the Stick may open now: the owner's yes, as far as its job (or, with no known job, its work) still needs it. */
const openNow = (r: AccessRow): Access => meet(r.granted, jobAccess(r) ?? join(r.wanted, r.granted));

export type Verdict = { ok: true } | { ok: false; message: string };

/** Whether a Stick may use this record type for this operation, before Pulsar is asked. Notes what it still needs. */
export async function mayOpen(query: SqlQuery, stick: string, doctype: string, op: string, now: Date = new Date()): Promise<Verdict> {
  const group = groupOf(doctype);
  if (!group) return { ok: true };
  const row = (await askedAbout(query, stick))[0];
  if (!row) return { ok: true }; // a set-up of its own: Pulsar decides, as it did
  const level: Level = op === "find" || op === "get" ? "look" : "change";
  if (row.earlier) {
    // Pulsar decides here too, until its owner says yes. A "Not now" is asked again when its job needs more than it opens today.
    const needs = rank(jobAccess(row)?.[group]) >= RANK[level] && rank(OPENS_TODAY[doctype]) < RANK[level];
    if (needs && row.declined[group] && row.declinedAt && now.getTime() - row.declinedAt.getTime() >= ASK_AGAIN_MS) {
      await query(`UPDATE sticks_record_access SET declined = '{}'::jsonb, declined_at = NULL WHERE bot_id = $1`, [stick]);
    }
    return { ok: true };
  }
  if (rank(openNow(row)[group]) >= RANK[level]) return { ok: true };
  const job = jobAccess(row);
  if (job && rank(job[group]) < RANK[level]) return { ok: false, message: refusals.notYourJob(group) };
  await query(`INSERT INTO sticks_record_access (bot_id) VALUES ($1) ON CONFLICT (bot_id) DO NOTHING`, [stick]);
  if (!job && rank(row.wanted[group]) < RANK[level]) {
    await query(`UPDATE sticks_record_access SET wanted = $2::jsonb WHERE bot_id = $1`, [stick, JSON.stringify(join(row.wanted, { [group]: level }))]);
  }
  if (!row.declined[group]) return { ok: false, message: refusals.waiting(group) };
  if (row.declinedAt && now.getTime() - row.declinedAt.getTime() < ASK_AGAIN_MS) return { ok: false, message: refusals.declined(group) };
  await query(`UPDATE sticks_record_access SET declined = '{}'::jsonb, declined_at = NULL WHERE bot_id = $1`, [stick]);
  return { ok: false, message: refusals.waiting(group) };
}

/** The person's name in Pulsar when they own the Stick's business. With no owner on record its admins count as such. */
export async function ownerName(query: SqlQuery, org: string, userId: string): Promise<string | undefined> {
  const rows = (await query(`SELECT "userId", role FROM member WHERE "organizationId" = $1`, [org])) as Array<{ userId: string; role: string | null }>;
  const owns = (role: string | null) => (role ?? "").split(",").some((r) => r.trim() === "owner");
  // The sign-up conversation runs as a person of its own (onboarding-sessions.ts), who owns nothing afterwards.
  const people = rows.filter((r) => !r.userId.startsWith("onboarding-"));
  const me = people.find((r) => r.userId === userId);
  if (!me) return undefined;
  if (owns(me.role) || (!people.some((r) => owns(r.role)) && holdsOrgAdminRole(me.role))) return pulsarNameOf(userId);
  return undefined;
}

export type AccessDeps = {
  query: SqlQuery;
  secret: string;
  /** Whether the plan of this Stick's business has the plugin. */
  allowed: (stick: string) => Promise<(plugin: string) => boolean>;
  postAsk: (stick: Lead, text: string, detail: string) => Promise<PostedAsk | undefined>;
  postNote: (stick: Lead, text: string) => Promise<void>;
  closeAsk: (a: { runId: string; messageId: string; answer: string }) => Promise<void>;
  call?: AccountCall;
  log?: (msg: string, f: Record<string, unknown>) => void;
};

/** Tells the Stick's own Pulsar what it may open. "refused" when Pulsar says the person is not the owner there. */
async function sync(deps: AccessDeps, row: AccessRow): Promise<"open" | "refused" | "later"> {
  const send: AccountCall = deps.call ?? ((target, body) => pulsarCall(target, "/sticks/access", deps.secret, body, 15_000));
  const access = openNow(row);
  const target = await targetForOrg(deps.query, row.org);
  if (!target) return "later";
  try {
    const answer = await send(target, { stick: row.id, access, approved_by: row.approvedBy });
    if (answer.ok !== true) {
      deps.log?.("record access not set", { stick: row.id, reason: String(answer.reason ?? "unknown") });
      return /owner/.test(String(answer.reason ?? "")) ? "refused" : "later";
    }
  } catch (error) {
    deps.log?.("record access call failed", { stick: row.id, error: String(error) });
    return "later";
  }
  await deps.query(`UPDATE sticks_record_access SET synced = $2::jsonb WHERE bot_id = $1`, [row.id, JSON.stringify(access)]);
  return "open";
}

/** One pass: Pulsar holds what each Stick may open, and each question that is still open is on a card. */
export async function accessPass(deps: AccessDeps, now: Date = new Date()): Promise<{ asked: string[] }> {
  const { query } = deps;
  const asked: string[] = [];
  for (const row of await askedAbout(query)) {
    await query(`INSERT INTO sticks_record_access (bot_id) VALUES ($1) ON CONFLICT (bot_id) DO NOTHING`, [row.id]);
    // Nothing is asked before Pulsar has the account and holds it closed. One hired earlier keeps its rights: Pulsar hears
    // nothing about it before the owner's yes.
    if (row.earlier) {
      if (!jobAccess(row)) continue;
    } else if (!row.synced || !same(row.synced, openNow(row))) {
      if ((await sync(deps, row)) !== "open") continue;
    }
    const need = inPlan(jobAccess(row) ?? row.wanted, await deps.allowed(row.id));
    const missing = build((g) => (row.declined[g] ? undefined : beyond(need, row.granted)[g]));
    if (row.asked && row.runId && row.messageId) {
      if (same(row.asked, missing)) continue;
      // The job changed under the card: its list would no longer be true.
      await deps.closeAsk({ runId: row.runId, messageId: row.messageId, answer: "changed" });
      await query(`UPDATE sticks_record_access SET asked = NULL, run_id = NULL, message_id = NULL WHERE bot_id = $1`, [row.id]);
    }
    if (none(missing) || now.getTime() - row.createdAt.getTime() < CARD_AFTER_MS) continue;
    const { text, detail } = accessCard(row.name, jobTitle(row.description), missing, row.earlier);
    const ask = await deps.postAsk({ id: row.id, spaceId: row.spaceId, userId: row.userId }, text, detail);
    if (!ask) continue;
    await query(`UPDATE sticks_record_access SET asked = $2::jsonb, run_id = $3, message_id = $4 WHERE bot_id = $1`, [
      row.id, JSON.stringify(missing), ask.runId, ask.messageId,
    ]);
    asked.push(row.id);
  }
  return { asked };
}

/** Keeps the owner's yes and opens it in Pulsar. A yes Pulsar refuses is taken back. */
async function grant(deps: AccessDeps, row: AccessRow, access: Access, by: string, now: Date): Promise<"open" | "refused" | "later"> {
  const save = (granted: Access, approvedBy: string | null, at: Date | null) =>
    deps.query(`UPDATE sticks_record_access SET granted = $2::jsonb, approved_by = $3, approved_at = COALESCE($4, approved_at) WHERE bot_id = $1`, [
      row.id, JSON.stringify(granted), approvedBy, at,
    ]);
  const next: AccessRow = { ...row, granted: join(row.granted, access), approvedBy: by };
  await save(next.granted, by, now);
  const done = await sync(deps, next);
  if (done === "refused") await save(row.granted, row.approvedBy, null);
  return done;
}

/**
 * The owner's yes on the setup screen, for a Stick they just hired there. `shown` is the list the screen showed: only
 * what was on it, and only what the job needs, is opened. Undefined when this Stick does not wait for a yes.
 */
export async function allowAtHire(deps: AccessDeps, stick: string, by: string, shown: Access, now: Date = new Date()): Promise<Access | undefined> {
  const row = (await askedAbout(deps.query, stick))[0];
  if (!row || row.earlier) return undefined;
  await deps.query(`INSERT INTO sticks_record_access (bot_id) VALUES ($1) ON CONFLICT (bot_id) DO NOTHING`, [stick]);
  const access = meet(shown, inPlan(jobAccess(row) ?? {}, await deps.allowed(stick)));
  if (none(access)) return {};
  return (await grant(deps, row, access, by, now)) === "refused" ? {} : access;
}

export type AccessAnswer = { spaceId: string; runId: string; messageId: string; answeredByUserId: string; answer: string };

/** The ask-answer hook: true when the answer was one of these cards', false for any other card. */
export async function answerAccessCard(deps: AccessDeps, input: AccessAnswer, now: Date = new Date()): Promise<boolean> {
  const { query } = deps;
  await ensureTables(query);
  const held = (await query(`SELECT bot_id FROM sticks_record_access WHERE run_id = $1 AND message_id = $2`, [input.runId, input.messageId])) as Array<{ bot_id: string }>;
  if (!held[0]) return false;
  const row = (await askedAbout(query, held[0].bot_id))[0];
  if (!row?.asked || row.spaceId !== input.spaceId) return true;
  const yes = input.answer === ACCESS_ACTIONS[0].id;
  if (!yes && input.answer !== ACCESS_ACTIONS[1].id) return true;
  const stick: Lead = { id: row.id, spaceId: row.spaceId, userId: row.userId };
  const by = await ownerName(query, row.org, input.answeredByUserId);
  if (!by) {
    await deps.postNote(stick, "Only the owner of the business can answer this. Nothing was opened.");
    return true;
  }
  // Taken once: a second tap finds no open card.
  const taken = (await query(
    `UPDATE sticks_record_access SET asked = NULL, run_id = NULL, message_id = NULL WHERE bot_id = $1 AND message_id = $2 RETURNING 1`,
    [row.id, input.messageId],
  )) as unknown[];
  if (!taken.length) return true;
  const done = yes ? await grant(deps, row, row.asked, by, now) : "open";
  if (done === "refused") {
    await query(`UPDATE sticks_record_access SET asked = $2::jsonb, run_id = $3, message_id = $4 WHERE bot_id = $1`, [
      row.id, JSON.stringify(row.asked), input.runId, input.messageId,
    ]);
    await deps.postNote(stick, "Your business does not know you as its owner, so nothing was opened. The question is still open.");
    return true;
  }
  if (!yes) {
    await query(`UPDATE sticks_record_access SET declined = $2::jsonb, declined_at = $3 WHERE bot_id = $1`, [
      row.id, JSON.stringify(join(row.declined, row.asked)), now,
    ]);
  }
  await deps.closeAsk({ runId: input.runId, messageId: input.messageId, answer: input.answer });
  await deps.postNote(
    stick,
    !yes
      ? "Okay, I won't open those. I'll ask again only if my work needs them."
      : done === "open"
        ? "Thank you. I can open those now, and nothing else of the business's records."
        : "Thank you. I'll be able to open those in a few minutes.",
  );
  return true;
}
