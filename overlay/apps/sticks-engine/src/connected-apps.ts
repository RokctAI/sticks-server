// A Stick sees only the apps the person behind its run has connected (Ray, 2026-12-12: "Shouldn't it see plugin not
// connected and not use it?"). Each plugin's tools are offered when Pulsar's api.connectors.<id>.status says that
// person's connection is there. Anything else Pulsar says (no such command, an error) keeps the tools, so a Pulsar
// hiccup never takes a working app away; the tool itself then answers "not connected". Cached per Stick and person
// for five minutes, so each run does not ask Pulsar again.
// The other mailbox (email-plugin.ts) is one of them too: its tools stayed when no mailbox was connected, so a Stick only
// found out when it sent, after the owner's Approve (Ray 2026-12-24).
import { EMAIL_OPS, EMAIL_PLUGIN_NAME } from "./email-plugin.js";
import { PLUGIN_TOOLS } from "./plugin-tools.generated.js";
import type { GatewayCall } from "./plugin-tools.js";

const TTL_MS = 5 * 60_000;
const cache = new Map<string, { states: Record<string, AppState>; at: number }>();

/** What Pulsar says of one app for one person. connected: undefined when it does not say. paused: the company uses another
 * app for its job. ready: whether this server can sign in to it at all; undefined when Pulsar does not say. */
export type AppState = { connected?: boolean; paused?: boolean; ready?: boolean };

/** Each app's Stick tools: the plugins repo's, and the other mailbox's. */
const APP_TOOLS: Readonly<Record<string, readonly string[]>> = {
  ...Object.fromEntries(Object.entries(PLUGIN_TOOLS).map(([plugin, tools]) => [plugin, tools.map((t) => t.name)])),
  [EMAIL_PLUGIN_NAME]: EMAIL_OPS.map((op) => `email_${op}`),
};
export const APP_TOOL_NAMES: readonly string[] = Object.values(APP_TOOLS).flat();

/** Status words Pulsar uses for an app with no login. Sage answers { status: "not_connected" } (core
 * connectors_sage.py), with no `connected` field, so it was never read as off and its tools stayed (Ray 2026-12-15,
 * Stick self-test: Sage tools tried, Sage 403). */
const NOT_CONNECTED = new Set(["not_connected", "disconnected"]);

/** True only when Pulsar's status answer says the app is connected; undefined when it does not say. */
export function connectedFrom(answer: unknown): boolean | undefined {
  const a = answer as { connected?: unknown; status?: unknown } | null;
  if (!a || typeof a !== "object") return undefined;
  if (a.status === "error") return undefined;
  if (typeof a.connected === "boolean") return a.connected;
  if (a.status === "connected") return true;
  if (typeof a.status === "string" && NOT_CONNECTED.has(a.status)) return false;
  return undefined;
}

/** What Pulsar says now of every app a Stick has tools for. */
export async function readAppStates(call: GatewayCall): Promise<Record<string, AppState>> {
  const read = async (app: string): Promise<[string, AppState]> => {
    try {
      const answer = await call(`api.connectors.${app}.status`, {});
      const { paused, sign_in_ready } = (answer ?? {}) as { paused?: unknown; sign_in_ready?: unknown };
      const connected = connectedFrom(answer);
      return [app, { ...(connected === undefined ? {} : { connected }), ...(paused === true ? { paused: true } : {}), ...(typeof sign_in_ready === "boolean" ? { ready: sign_in_ready } : {}) }];
    } catch {
      return [app, {}];
    }
  };
  return Object.fromEntries(await Promise.all(Object.keys(APP_TOOLS).map(read)));
}

/** The same, asked at most every five minutes for this Stick and person. */
export async function appStates(key: string, call: GatewayCall, now = Date.now()): Promise<Record<string, AppState>> {
  const hit = cache.get(key);
  if (hit && now - hit.at < TTL_MS) return hit.states;
  const states = await readAppStates(call);
  cache.set(key, { states, at: now });
  return states;
}

/** The tool names to hide for this Stick and person. */
export async function unconnectedAppTools(key: string, call: GatewayCall, now = Date.now()): Promise<string[]> {
  const states = await appStates(key, call, now);
  return Object.entries(APP_TOOLS).flatMap(([app, tools]) => (states[app]?.connected === false ? tools : [])).sort();
}

/** After somebody connected or disconnected an app, and for tests. */
export function forgetConnectedApps(): void {
  cache.clear();
}

// One home per job (Ray 2026-12-12, core pulsar/job_homes.py). When the company picked another app as a job's home
// (HubSpot as the CRM, Xero for the books), the other one is paused: Pulsar's api.connectors.homes.paused lists plugin
// ids and our own pulsar-<area> plugins. Paused plugins are treated as not approved, so their tools are hidden and
// their calls refused. Pulsar not answering pauses nothing. Cached per site for five minutes.
const pausedCache = new Map<string, { paused: string[]; at: number }>();

export async function pausedProviders(key: string, call: GatewayCall, now = Date.now()): Promise<string[]> {
  const hit = pausedCache.get(key);
  if (hit && now - hit.at < TTL_MS) return hit.paused;
  let paused: string[] = [];
  try {
    const out = (await call("api.connectors.homes.paused", {})) as { paused?: unknown } | null;
    if (out && Array.isArray(out.paused)) paused = out.paused.filter((p): p is string => typeof p === "string");
  } catch {
    paused = [];
  }
  pausedCache.set(key, { paused, at: now });
  return paused;
}

/** The plugin tool names of paused plugins (our own pulsar-<area> plugins are handled by the approved set). */
export function pausedAppTools(paused: readonly string[]): string[] {
  return paused.flatMap((p) => (PLUGIN_TOOLS[p] ?? []).map((t) => t.name)).sort();
}

/** For tests. */
export function forgetPausedProviders(): void {
  pausedCache.clear();
}
