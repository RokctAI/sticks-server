import { describe, expect, it } from "vitest";
import { appContract } from "../../../packages/contracts/src/index.ts";
import { heldMayDo, heldWords, signInOf } from "./held-sign-ins.js";

const calls: string[] = [];
const walk = (o: unknown, path: string[]): void => {
  if (!o || typeof o !== "object") return;
  if ("~orpc" in o) calls.push(path.join("/"));
  else for (const [k, v] of Object.entries(o)) walk(v, [...path, k]);
};
walk(appContract, []);

describe("a sign-in that only reads", () => {
  it("may do none of the calls that answer, change, send for somebody or show a secret", () => {
    const may = calls.filter((c) => heldMayDo("POST", `/rpc/${c}`));
    expect(calls.length).toBeGreaterThan(400);
    // Every call that it may make, by its last word: whoever adds one reads here what it lets through.
    expect([...new Set(may.map((c) => c.slice(c.lastIndexOf("/") + 1)))].sort()).toMatchInlineSnapshot(`
      [
        "activities",
        "all",
        "available",
        "bootstrap",
        "breakdown",
        "budget",
        "catalog",
        "checklist",
        "comments",
        "credentials",
        "effective",
        "events",
        "favicon",
        "files",
        "forRole",
        "get",
        "getAccess",
        "getById",
        "head",
        "health",
        "history",
        "homeVersions",
        "items",
        "limits",
        "list",
        "listArchived",
        "listForMentions",
        "listSpace",
        "listVersions",
        "mailboxes",
        "markRead",
        "markUnread",
        "me",
        "messages",
        "pins",
        "pluginPreview",
        "preview",
        "providerConfig",
        "providers",
        "query",
        "range",
        "relations",
        "releaseFreshness",
        "role",
        "screen",
        "send",
        "sourcePresets",
        "status",
        "stop",
        "stopHelper",
        "subscribe",
        "subscribeCalls",
        "suggestions",
        "summary",
        "templates",
        "thread",
        "threads",
        "transcript",
        "upcoming",
        "voices",
      ]
    `);
    expect(may.filter((c) => /answer|set|update|create|remove|accept|approve|respond|confirm|reveal|token|secret|vault|key|connect$|begin|complete|install|upload|input|takeover/i.test(c))).toMatchInlineSnapshot(`
      [
        "updater/status",
        "capabilities/sourcePresets",
        "integrationSetup/get",
        "messaging/installations/list",
      ]
    `);
  });

  it("reads by method elsewhere, and keeps its own ways", () => {
    expect(heldMayDo("GET", "/internal/home")).toBe(true);
    expect(heldMayDo("GET", "/rpc/threads/answer")).toBe(false);
    expect(heldMayDo("POST", "/rpc/threads/answer/")).toBe(false);
    for (const path of ["/internal/waiting/answer", "/internal/record-access/allow", "/internal/teach/link", "/api/anything", "/rpc/mail/send", "/rpc/computer/input"]) expect(heldMayDo("POST", path), path).toBe(false);
    for (const path of ["/internal/owner-computer/revoke", "/api/auth/sign-out", "/rpc/threads/send", "/rpc/threads/stop"]) expect(heldMayDo("POST", path), path).toBe(true);
  });

  it("takes the sign-in from the signed body only as it is meant", () => {
    expect(signInOf({ body: { login: "in_1", held: true } })).toEqual({ login: "in_1", held: true });
    expect(signInOf({ body: { login: "a b", held: true } })).toEqual({ login: "", held: false });
    expect(signInOf({ body: {} })).toEqual({ login: "", held: false });
    expect(signInOf(null)).toEqual({ login: "", held: false });
  });

  it("says where to answer", () => {
    expect(heldWords("Naledi", true, true)).toBe("Naledi is using your computer, so answer on your phone.");
    expect(heldWords("Naledi", false, true)).toBe("Naledi used your computer. Say yes in Naledi's chat on your phone first.");
    expect(heldWords("Naledi", true, false)).toContain("Press Stop, then sign out and sign in again.");
    expect(heldWords("Naledi", false, false)).toBe("Naledi used your computer. Sign out here and sign in again first.");
  });
});
