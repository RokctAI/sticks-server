import { describe, expect, it } from "vitest";
import { PLUGIN_TOOL_INDEX, PLUGIN_TOOL_NAMES, PluginToolError, runPluginTool } from "./plugin-tools.js";
import { STICKS_PLUGIN_TOOL_NAMES, STICKS_PLUGIN_WRITE_TOOLS } from "../../../packages/contracts/src/bots/sticks-plugin-tools.generated.ts";

describe("plugins repo tools", () => {
  it("the engine and the upstream lists name the same tools", () => {
    expect([...PLUGIN_TOOL_NAMES].sort()).toEqual([...STICKS_PLUGIN_TOOL_NAMES].sort());
    const writes = PLUGIN_TOOL_NAMES.filter((n) => PLUGIN_TOOL_INDEX.get(n)!.tool.write).sort();
    expect(writes).toEqual([...STICKS_PLUGIN_WRITE_TOOLS].sort());
  });

  it("Sage calls its own Pulsar commands through the Stick's gateway", async () => {
    const calls: string[] = [];
    const out = await runPluginTool("sage_list_customers", { query: "Helios", stick: "x" }, async (cmd, payload) => {
      calls.push(cmd);
      if (cmd.endsWith(".connection")) return { status: "error", message: "no handler for api.connectors.sage.connection" };
      expect(payload).toEqual({ query: "Helios", limit: 20 });
      return { status: "ok", results: [] };
    });
    expect(calls).toEqual(["api.connectors.sage.connection", "api.connectors.sage.customers"]);
    expect(out).toEqual({ status: "ok", results: [] });
  });

  it("a plugin with a connection gets it as ctx.connection", async () => {
    const seen: string[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      seen.push(String((init.headers as Record<string, string>).Authorization));
      return new Response(JSON.stringify({ ok: true, channels: [] }), { status: 200 });
    }) as typeof fetch;
    try {
      await runPluginTool("slack_list_channels", {}, async () => ({ connection: { bot_token: "xoxb-1", team_id: "T1" } }));
    } finally {
      globalThis.fetch = real;
    }
    expect(seen).toEqual(["Bearer xoxb-1"]);
  });

  it("a person who never connected gets Pulsar's own line", async () => {
    await expect(runPluginTool("m365_list_mail", {}, async () => ({ status: "error", message: "Connect this app first." }))).rejects.toThrow("Connect this app first.");
  });

  it("an app with no connection is an answer the Stick can say in one line, not a failed tool", async () => {
    const out = (await runPluginTool("slack_list_channels", {}, async () => ({ connection: {} }))) as { connected: boolean; note: string };
    expect(out.connected).toBe(false);
    expect(out.note).toContain("Slack is not connected");
  });

  it("a Sage call Pulsar refuses because Sage is not connected is the one-line answer, not a failed tool", async () => {
    const calls: string[] = [];
    const out = (await runPluginTool("sage_list_invoices", {}, async (cmd) => {
      calls.push(cmd);
      if (cmd === "api.connectors.sage.status") return { status: "not_connected" };
      if (cmd.endsWith(".connection")) return { status: "error", message: "no handler for api.connectors.sage.connection" };
      return { status: "error", message: "HTTP 403" };
    })) as { connected: boolean; note: string };
    expect(out).toEqual({ connected: false, note: "Sage is not connected. Leave it out, or say so in one line." });
    expect(calls).toEqual(["api.connectors.sage.connection", "api.connectors.sage.invoices", "api.connectors.sage.status"]);
  });

  it("Pulsar refusing the connection step for an app nobody connected stops before any app call", async () => {
    const calls: string[] = [];
    const out = (await runPluginTool("sage_list_customers", {}, async (cmd) => {
      calls.push(cmd);
      return cmd.endsWith(".status") ? { status: "not_connected" } : { status: "error", message: "HTTP 403" };
    })) as { connected: boolean; note: string };
    expect(out.connected).toBe(false);
    expect(out.note).toContain("Sage is not connected");
    expect(calls).toEqual(["api.connectors.sage.connection", "api.connectors.sage.status"]);
  });

  it("a Sage call that fails while Sage is connected is still a failed tool", async () => {
    await expect(
      runPluginTool("sage_list_customers", {}, async (cmd) =>
        cmd === "api.connectors.sage.status" ? { status: "connected" } : cmd.endsWith(".connection") ? { status: "error", message: "no handler" } : { status: "error", message: "Sage is busy" },
      ),
    ).rejects.toMatchObject({ status: 502, message: "Sage is busy" });
  });

  it("unknown tools are refused", async () => {
    await expect(runPluginTool("nope", {}, async () => ({}))).rejects.toBeInstanceOf(PluginToolError);
  });
});
