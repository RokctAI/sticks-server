// Plugins repo tools (RokctAI/plugins, patch 0040). scripts/sync_plugins.mjs copies each plugin's Sticks side into
// plugins/<id>.ts and lists its tools in plugin-tools.generated.ts. A call arrives at /internal/plugin-tools/<tool>
// (stick-tools.ts) and runs here, in the engine, with:
// - ctx.connection: the shared connection of the person who asked the Stick, from Pulsar api.connectors.<id>.connection
//   (core plugin_connections.py). Refreshed there when it expires. Never shown to the model.
// - ctx.pulsar.call(cmd, args): the Stick's own Pulsar account on the one gateway (Sage keeps its login in Pulsar).
// - ctx.openFile(file): the words or pages of a file the tool fetched (open-file.ts); its bytes never go to the Stick.
// - ctx.picture(id): a picture that already stands in the Stick's chat (chat-picture.ts), for an app that posts one.
// Writes never get here unasked: patch 0040 puts every write tool in the owner's approval list.
import { PLUGIN_TOOLS, type PluginTool } from "./plugin-tools.generated.js";
import { connectedFrom } from "./connected-apps.js";
import type { AttachedFile, OpenedFile } from "./open-file.js";

export const PLUGIN_TOOL_INDEX: ReadonlyMap<string, { plugin: string; tool: PluginTool }> = new Map(
  Object.entries(PLUGIN_TOOLS).flatMap(([plugin, tools]) => tools.map((tool) => [tool.name, { plugin, tool }] as const)),
);
export const PLUGIN_TOOL_NAMES = [...PLUGIN_TOOL_INDEX.keys()];

export class PluginToolError extends Error {
  constructor(message: string, readonly status: 400 | 403 | 404 | 502) {
    super(message);
  }
}

/** One gateway call as this Stick, for the person who asked. Returns Pulsar's answer (its `message` when wrapped). */
export type GatewayCall = (cmd: string, payload: Record<string, unknown>) => Promise<unknown>;

function failed(out: unknown): string | undefined {
  const o = out as { status?: unknown; message?: unknown; error?: unknown } | null;
  if (o && o.status === "error") return typeof o.message === "string" ? o.message : "the app refused";
  if (o && typeof o.error === "string") return o.error;
  return undefined;
}

const LABELS: Readonly<Record<string, string>> = {
  google_calendar: "Google Calendar",
  google_drive: "Google Drive",
  linkedin: "LinkedIn",
  m365: "Microsoft 365",
  quickbooks: "QuickBooks",
  whatsapp: "WhatsApp",
};

/** The app's name as the person sees it on the Plugins screen. */
export function pluginLabel(plugin: string): string {
  return LABELS[plugin] ?? plugin.charAt(0).toUpperCase() + plugin.slice(1);
}

/** The shared connection of the person a call is made for, when they have that app connected. For the engine's own looks. */
export async function connectionOf(plugin: string, call: GatewayCall): Promise<Record<string, unknown> | undefined> {
  const got = await call(`api.connectors.${plugin}.connection`, {});
  const connection = (got as { connection?: unknown } | null)?.connection;
  return !failed(got) && connection && typeof connection === "object" ? (connection as Record<string, unknown>) : undefined;
}

const notConnected = (what: string) => ({ connected: false, note: `${what}. Leave it out, or say so in one line.` });

/** What the engine can hand a tool beside its connection. */
export type PluginHelp = {
  openFile?: (file: AttachedFile) => Promise<OpenedFile>;
  picture?: (id: string) => Promise<{ bytes: Uint8Array; mimeType: string } | null>;
};

/** Runs one plugin tool. The connection is fetched only for plugins that keep one (not Sage, which uses ctx.pulsar). */
export async function runPluginTool(name: string, input: unknown, call: GatewayCall, help: PluginHelp = {}): Promise<unknown> {
  const hit = PLUGIN_TOOL_INDEX.get(name);
  if (!hit) throw new PluginToolError(`unknown tool ${name}`, 404);
  const args = input && typeof input === "object" && !Array.isArray(input) ? { ...(input as Record<string, unknown>) } : {};
  for (const key of ["stick", "thread", "stick_id", "thread_id"]) delete args[key];
  // A plugin that keeps its login in Pulsar (Sage) is refused by Pulsar (a 403) when nobody connected it. One status
  // call tells: an app that is not connected is a one-line answer, never a failed tool (Ray 2026-12-15, Sage 403).
  const offNow = async () => connectedFrom(await call(`api.connectors.${hit.plugin}.status`, {}).catch(() => undefined)) === false;
  let connection: Record<string, unknown> = {};
  const got = await call(`api.connectors.${hit.plugin}.connection`, {});
  const err = failed(got);
  if (!err) connection = ((got as { connection?: Record<string, unknown> })?.connection ?? {}) as Record<string, unknown>;
  else if (!/no handler|not found|unknown|not allowed/i.test(err)) {
    if (await offNow()) return notConnected(`${pluginLabel(hit.plugin)} is not connected`);
    throw new PluginToolError(err, 400);
  }
  const ctx = {
    connection,
    ...help,
    pulsar: {
      call: async (cmd: string, payload: Record<string, unknown>) => {
        if (!cmd.startsWith(`api.connectors.${hit.plugin}.`)) throw new PluginToolError(`${hit.plugin} may only call its own commands`, 403);
        return call(cmd, payload);
      },
    },
  };
  try {
    return await (hit.tool.run as (i: unknown, c: unknown) => Promise<unknown>)(args, ctx);
  } catch (error) {
    if (error instanceof PluginToolError) throw error;
    // An app the person never connected is an answer, not a failure (Ray, 2026-12-12: Mandy's brief showed Gmail and
    // M365 as failed tools). The Stick says so in one line and moves on.
    const message = error instanceof Error ? error.message : String(error);
    if (/ is not connected$/.test(message)) return notConnected(message);
    if (await offNow()) return notConnected(`${pluginLabel(hit.plugin)} is not connected`);
    throw new PluginToolError(message, 502);
  }
}
