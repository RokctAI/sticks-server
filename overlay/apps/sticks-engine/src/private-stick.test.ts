import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { BUILTIN_TOOL_NAMES } from "../../../packages/contracts/src/bots/builtin-tools.ts";
import { teamNote } from "./team-note.js";
import { PRIVATE_DISABLED_TOOLS, PRIVATE_INSTRUCTIONS, PRIVATE_TOOLS } from "./private-stick.js";
import { isPrivateSpace, isPrivateStick, notPrivateSql } from "./private-stick-key.js";
import { STATELESS_DISABLED_TOOLS } from "./stateless-stick.js";

// The private chat that deletes itself (agent queue item 1229), what can be seen without a database.
describe("a private chat's Stick", () => {
  it("has only tools that exist, and every other one is off", () => {
    expect(PRIVATE_TOOLS.filter((t) => !(BUILTIN_TOOL_NAMES as readonly string[]).includes(t))).toEqual([]);
    expect(PRIVATE_TOOLS.length + PRIVATE_DISABLED_TOOLS.length).toBe(BUILTIN_TOOL_NAMES.length);
  });

  it("keeps nothing and reaches nothing of the business", () => {
    // write_file writes on its own computer, which goes with it; what it attaches is what the person keeps.
    const keeps = STATELESS_DISABLED_TOOLS.filter((t) => t !== "write_file");
    expect(PRIVATE_TOOLS.filter((t) => keeps.includes(t))).toEqual([]);
    expect(PRIVATE_TOOLS.filter((t) => /^(pulsar|email|tenders|documents|github|board|ticket|schedule|bot_|message_bot|ask_chief)/.test(t))).toEqual([]);
  });

  it("is told what stays, and promises no more than is true", () => {
    expect(PRIVATE_INSTRUCTIONS).toContain("files you attach stay");
    expect(PRIVATE_INSTRUCTIONS).toContain("safety copies");
  });

  it("is told apart by its key", () => {
    expect([isPrivateSpace("sticks-private-1"), isPrivateSpace("b2"), isPrivateSpace(undefined)]).toEqual([true, false, false]);
    expect([isPrivateStick("sticks-private:x"), isPrivateStick("lead"), isPrivateStick(null)]).toEqual([true, false, false]);
    expect(notPrivateSql(`b."spawnKey"`)).toBe(`NOT starts_with(COALESCE(b."spawnKey", ''), 'sticks-private:')`);
  });

  it("hears nothing of a team", () => {
    const me = { id: "p", name: "Private chat", description: null, spawnKey: "sticks-private:x", userId: "u" };
    expect(teamNote([me], "p", "u")).toBeUndefined();
  });

  it("is left out of every pass over all Sticks that writes, teaches or sums up", () => {
    const here = fileURLToPath(new URL(".", import.meta.url));
    const passes = ["end-of-day", "credits-low", "stick-account-ensure", "first-boot", "lead-stick", "hiring", "stick-training", "stick-genders", "team-note", "rooms", "job-feedback", "stick-v2", "last-results", "corrections"];
    expect(passes.filter((p) => !readFileSync(`${here}/${p}.ts`, "utf8").includes('from "./private-stick-key.js"'))).toEqual([]);
  });
});
