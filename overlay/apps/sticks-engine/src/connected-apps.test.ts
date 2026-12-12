import { beforeEach, describe, expect, it } from "vitest";
import { connectedFrom, forgetConnectedApps, unconnectedAppTools } from "./connected-apps.js";

describe("a Stick sees only the apps its person connected", () => {
  beforeEach(() => forgetConnectedApps());

  it("reads Pulsar's status answer", () => {
    expect(connectedFrom({ connected: false })).toBe(false);
    expect(connectedFrom({ connected: true, email: "a@b" })).toBe(true);
    expect(connectedFrom({ status: "connected" })).toBe(true);
    expect(connectedFrom({ status: "error", message: "no handler" })).toBeUndefined();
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
