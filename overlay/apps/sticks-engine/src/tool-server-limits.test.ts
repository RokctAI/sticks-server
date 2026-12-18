import { describe, expect, it } from "vitest";
import { limitToolServers, siteListsOn } from "./tool-server-limits.js";

describe("a Stick's local tool servers (queue item 84)", () => {
  it("stay off while the site lists are on, even when the operator turned them on", () => {
    const target: NodeJS.ProcessEnv = { MCP_STDIO_ENABLED: "true" };
    const line = limitToolServers({}, target);
    expect(target.MCP_STDIO_ENABLED).toBe("false");
    expect(line).toContain("STICKS_JOB_SITES=any");
  });

  it("run when STICKS_JOB_SITES=any turns the site lists off", () => {
    const target: NodeJS.ProcessEnv = { MCP_STDIO_ENABLED: "true" };
    expect(limitToolServers({ STICKS_JOB_SITES: " Any " }, target)).toBeUndefined();
    expect(target.MCP_STDIO_ENABLED).toBe("true");
  });

  it("change nothing when the operator never turned them on", () => {
    const target: NodeJS.ProcessEnv = {};
    expect(limitToolServers({}, target)).toBeUndefined();
    expect(target.MCP_STDIO_ENABLED).toBeUndefined();
  });

  it("read the lists as on for anything but any", () => {
    expect(siteListsOn({})).toBe(true);
    expect(siteListsOn({ STICKS_JOB_SITES: "off" })).toBe(true);
    expect(siteListsOn({ STICKS_JOB_SITES: "any" })).toBe(false);
  });
});
