import { beforeEach, describe, expect, it } from "vitest";
import { connectedFrom, forgetConnectedApps, forgetPausedProviders, pausedAppTools, pausedProviders, unconnectedAppTools } from "./connected-apps.js";

describe("a Stick sees only the apps its person connected", () => {
  beforeEach(() => forgetConnectedApps());

  it("reads Pulsar's status answer", () => {
    expect(connectedFrom({ connected: false })).toBe(false);
    expect(connectedFrom({ connected: true, email: "a@b" })).toBe(true);
    expect(connectedFrom({ status: "connected" })).toBe(true);
    expect(connectedFrom({ status: "error", message: "no handler" })).toBeUndefined();
    expect(connectedFrom({ status: "not_connected" })).toBe(false);
    expect(connectedFrom({ status: "choose_company", username: "a@b.co" })).toBeUndefined();
  });

  it("hides Sage's tools when Pulsar says Sage is not connected, and keeps them once it is", async () => {
    const sage = (status: string) => async (cmd: string) => (cmd === "api.connectors.sage.status" ? { status } : { status: "error" });
    const off = await unconnectedAppTools("mandy:a@b.co", sage("not_connected"), 0);
    expect(off).toContain("sage_list_customers");
    expect(off).toContain("sage_create_invoice");
    forgetConnectedApps();
    const on = await unconnectedAppTools("mandy:a@b.co", sage("connected"), 0);
    expect(on.some((t) => t.startsWith("sage_"))).toBe(false);
  });

  it("hides the other mailbox's tools too when none is connected, so no email is drafted for a send that can't happen", async () => {
    const mail = (connected: boolean) => async (cmd: string) => (cmd === "api.connectors.email.status" ? { connected } : { status: "error" });
    expect(await unconnectedAppTools("mandy:a@b.co", mail(false), 0)).toEqual(expect.arrayContaining(["email_send", "email_search"]));
    forgetConnectedApps();
    expect(await unconnectedAppTools("mandy:a@b.co", mail(true), 0)).toEqual([]);
  });

  it("hides the tools of apps that are not connected and keeps the rest, once per five minutes", async () => {
    let calls = 0;
    const call = async (cmd: string) => (calls++, cmd.includes(".slack.") ? { connected: true } : cmd.includes(".gmail.") ? { connected: false } : { status: "error" });
    const hidden = await unconnectedAppTools("mandy:ray@x", call, 0);
    expect(hidden).toContain("gmail_search");
    expect(hidden).not.toContain("slack_list_channels");
    expect(hidden).not.toContain("m365_list_events"); // Pulsar did not say: kept
    const before = calls;
    await unconnectedAppTools("mandy:ray@x", call, 60_000);
    expect(calls).toBe(before);
  });
});

describe("one home per job: a paused app's tools are hidden", () => {
  beforeEach(() => forgetPausedProviders());

  it("reads Pulsar's paused list once per five minutes and hides those plugins' tools", async () => {
    let calls = 0;
    const call = async () => (calls++, { paused: ["xero", "pulsar-crm"] });
    const paused = await pausedProviders("acme.example", call, 0);
    expect(paused).toEqual(["xero", "pulsar-crm"]);
    expect(pausedAppTools(paused).some((t) => t.startsWith("xero_"))).toBe(true);
    expect(pausedAppTools(paused)).not.toContain("gmail_search");
    await pausedProviders("acme.example", call, 60_000);
    expect(calls).toBe(1);
  });

  it("pauses nothing when Pulsar does not answer", async () => {
    expect(await pausedProviders("b.example", async () => { throw new Error("down"); }, 0)).toEqual([]);
    expect(await pausedProviders("c.example", async () => ({ status: "error" }), 0)).toEqual([]);
  });
});
