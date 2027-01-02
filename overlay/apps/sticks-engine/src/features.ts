// Hub feature switches (Ray 11-22 "Yes"): the hub resolves switches per plan with per-tenant overrides and sends
// them on get_subscription_status (agent#687). Pulsar keeps the latest and posts them here whenever they change
// (core#1630). If none ever arrived, everything is on, so older tenants keep working. Callers: Pulsar posts;
// the Sticks app and engine checks read GET /internal/features.
import { hubSite } from "./operator.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { ensureTable } from "./pulsar-link.js";

// operator: Team and Ultra plans may make a Stick the company's operator (Ray 2026-12-09); off until the hub says so.
// assign_people: Team and Ultra plans may assign a Stick to a staff member as a junior or PA (Ray 2026-12-06); off
// until the hub says so.
export const FEATURE_KEYS = ["plugin_building", "unsupported_service_plugins", "voice_calls", "hands_on", "operator", "assign_people"] as const;
export type FeatureKey = (typeof FEATURE_KEYS)[number];
export type Features = Record<FeatureKey, boolean>;
// Ray 11-28: a Stick never creates a plugin itself; people send a service request instead. Both plugin switches
// start OFF (the code stays). The hub can still turn them on. Everything else is on until the hub says otherwise.
export const ALL_ON: Features = { plugin_building: false, unsupported_service_plugins: false, voice_calls: true, hands_on: true, operator: false, assign_people: false };

export const FEATURES_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_features (
  id smallint PRIMARY KEY CHECK (id = 1),
  features jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
)`;

/** Keeps known boolean keys; a missing key keeps its current value. Unknown keys are ignored. */
export function mergeFeatures(current: Features, incoming: unknown): Features {
  const out = { ...current };
  if (incoming && typeof incoming === "object") {
    for (const k of FEATURE_KEYS) {
      const v = (incoming as Record<string, unknown>)[k];
      if (typeof v === "boolean") out[k] = v;
    }
  }
  return out;
}

export async function readFeatures(query: SqlQuery): Promise<Features> {
  const rows = (await query(`SELECT features FROM sticks_features WHERE id = 1`, [])) as Array<{ features: unknown }>;
  return mergeFeatures(ALL_ON, rows[0]?.features);
}

export async function saveFeatures(query: SqlQuery, incoming: unknown): Promise<Features> {
  const next = mergeFeatures(await readFeatures(query), incoming);
  await query(
    `INSERT INTO sticks_features (id, features) VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET features = EXCLUDED.features, updated_at = now()`,
    [JSON.stringify(next)],
  );
  return next;
}

// Plan gating (Ray 12-04): each Pulsar SDK comes to Sticks as its own plugin, and the engine switches off the
// plugins the tenant's plan does not allow. One docker can serve many tenants, so switches and the allowed list are
// kept per Pulsar site ("" is the one-tenant default). allowedPlugins null means the plan names no list: every
// plugin stays on, so tenants whose hub has not sent a list keep working.
export const SITE_FEATURES_TABLE_SQL = `CREATE TABLE IF NOT EXISTS sticks_site_features (
  site text PRIMARY KEY,
  features jsonb NOT NULL,
  allowed_plugins jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
)`;

export type SitePlan = { features: Features; allowedPlugins: string[] | null };

const PLUGIN_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/** A list of plugin names, null for "no list" (all on), or undefined when the value is missing or not usable. */
export function parseAllowedPlugins(v: unknown): string[] | null | undefined {
  if (v === null) return null;
  if (!Array.isArray(v)) return undefined;
  return [...new Set(v.filter((x): x is string => typeof x === "string" && PLUGIN_NAME.test(x)))].sort();
}

/** The hub's own business is no customer and has no plan row: what comes with Team and Ultra is on there (Ray 2026-12-10:
 * "always allow feature for hub"; 2026-12-19: Sticks Platforms is on Ultra). The rest stays as its switches say. */
function hubsOwn(plan: SitePlan, site: string): SitePlan {
  return site && site.toLowerCase() === hubSite() ? { ...plan, features: { ...plan.features, operator: true, assign_people: true } } : plan;
}

/** The plan for a site: its own row, else the default site's row, else the old one-row switches. */
export async function readSitePlan(query: SqlQuery, site = ""): Promise<SitePlan> {
  return hubsOwn(await storedSitePlan(query, site), site);
}

async function storedSitePlan(query: SqlQuery, site = ""): Promise<SitePlan> {
  await ensureTable(query, SITE_FEATURES_TABLE_SQL); // several turns can be the first to ask
  for (const s of site ? [site, ""] : [""]) {
    const rows = (await query(`SELECT features, allowed_plugins FROM sticks_site_features WHERE site = $1`, [s])) as Array<{ features: unknown; allowed_plugins: unknown }>;
    if (rows[0]) return { features: mergeFeatures(ALL_ON, rows[0].features), allowedPlugins: parseAllowedPlugins(rows[0].allowed_plugins) ?? null };
  }
  return { features: await readFeatures(query), allowedPlugins: null };
}

/** Saves a site's switches and allowed list. A missing key or list keeps its current value. */
export async function saveSitePlan(query: SqlQuery, site: string, incoming: unknown): Promise<SitePlan> {
  const current = await storedSitePlan(query, site);
  const raw = incoming && typeof incoming === "object" ? (incoming as Record<string, unknown>).allowed_plugins : undefined;
  const parsed = parseAllowedPlugins(raw);
  const next: SitePlan = { features: mergeFeatures(current.features, incoming), allowedPlugins: parsed === undefined ? current.allowedPlugins : parsed };
  await query(
    `INSERT INTO sticks_site_features (site, features, allowed_plugins) VALUES ($1, $2, $3)
     ON CONFLICT (site) DO UPDATE SET features = EXCLUDED.features, allowed_plugins = EXCLUDED.allowed_plugins, updated_at = now()`,
    [site, JSON.stringify(next.features), next.allowedPlugins === null ? null : JSON.stringify(next.allowedPlugins)],
  );
  return next;
}

/** What the hub's list speaks of (agent subscriptions SDK_PLUGINS): Pulsar's areas, tenders and email. */
const inPlansList = (plugin: string): boolean => plugin.startsWith("pulsar-") || plugin === "tenders" || plugin === "email";

/**
 * True when the plan lets this plugin run. No list means every plugin is allowed. An app that a person connects with their
 * own account (Gmail, Calendar, Drive, GitHub, LinkedIn, ...) comes with every plan and is never in the list: a list
 * without it says nothing about it (Connect app failed on every business with a list, 2026-12-31).
 */
export function pluginAllowed(plan: SitePlan, plugin: string): boolean {
  return plan.allowedPlugins === null || !inPlansList(plugin) || plan.allowedPlugins.includes(plugin);
}

/** What a Stick hears about something a higher plan brings, so it offers the upgrade instead of another way round. */
export const NOT_IN_PLAN = "This is not in your plan. Tell the person it needs a plan upgrade; do not try another way to do it.";

/** What it hears about any other part that is off. Every plan keeps those (Ray 2026-12-19), so an upgrade opens nothing. */
export const NOT_OPEN = "Nothing was done. This part is switched off for this business, and not because of its plan: never tell the person to upgrade. Say in one line what you could not do and that Sticks Platforms has to look at it; do not try another way to do it.";

/** Why pluginAllowed said no to this plugin: only tenders come with a higher plan. */
export const planRefusal = (plugin: string): string => (plugin === "tenders" ? NOT_IN_PLAN : NOT_OPEN);
