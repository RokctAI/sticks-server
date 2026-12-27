import { describe, expect, it } from "vitest";
import { fakeGivenRoutines } from "./given-routines-fake.js";
import { briefPrompt } from "./lead-stick.js";
import { OperatorError, hubSite, operatorAllowed, parseShareholders, shareholderBriefPrompt, syncBriefAudience } from "./operator.js";

function fakeDb(opts: { operator?: boolean; op?: { bot_id: string; shareholders: unknown[] }; prompt: string }) {
  const updates: unknown[][] = [];
  const given = fakeGivenRoutines();
  const query = async (text: string, values: unknown[] = []) => {
    const known = given(text, values);
    if (known) return known;
    if (text.startsWith("CREATE TABLE")) return [];
    if (text.includes("FROM sticks_operator")) return opts.op ? [{ space_id: "s1", site: "acme", ...opts.op }] : [];
    if (text.includes("FROM bots")) return [{ id: "kabelo", spaceId: "s1", userId: "u1" }];
    if (text.includes("FROM sticks_site_features")) return values[0] === "acme" ? [{ features: { operator: !!opts.operator }, allowed_plugins: null }] : [];
    if (text.includes("FROM routines")) return [{ id: "r1", prompt: opts.prompt }];
    if (text.startsWith("UPDATE routines")) {
      updates.push(values);
      return [];
    }
    throw new Error(`unexpected query: ${text}`);
  };
  return { query, updates };
}

const holders = [{ name: "Thandi", email: "thandi@example.com" }];

describe("operator brief goes to the shareholders (Ray 2026-12-09)", () => {
  it("an operator Stick on a plan that allows it briefs the shareholders by email", async () => {
    const db = fakeDb({ operator: true, op: { bot_id: "kabelo", shareholders: holders }, prompt: briefPrompt("owner") });
    expect(await syncBriefAudience(db.query)).toBe(1);
    expect(db.updates[0]![0]).toBe(shareholderBriefPrompt(holders));
    expect(db.updates[0]![0]).toContain("thandi@example.com");
  });

  it("goes back to the owner when the plan stops allowing operator", async () => {
    const db = fakeDb({ operator: false, op: { bot_id: "kabelo", shareholders: holders }, prompt: shareholderBriefPrompt(holders) });
    expect(await syncBriefAudience(db.query)).toBe(1);
    expect(db.updates[0]![0]).toBe(briefPrompt("owner"));
  });

  it("leaves a brief the owner rewrote alone", async () => {
    const db = fakeDb({ operator: true, op: { bot_id: "kabelo", shareholders: holders }, prompt: "my own brief" });
    expect(await syncBriefAudience(db.query)).toBe(0);
  });

  it("shareholders need a name and a valid email", () => {
    expect(() => parseShareholders([{ name: "", email: "x@y.z" }])).toThrow(OperatorError);
    expect(parseShareholders([{ name: "A", email: "A@B.co" }, { name: "A2", email: "a@b.co" }])).toEqual([{ name: "A2", email: "a@b.co" }]);
  });
});

describe("the hub always allows operator (Ray 2026-12-10)", () => {
  it("names the hub by STICKS_HUB_SITE, else the host of STICKS_HUB_URL", () => {
    expect(hubSite({ STICKS_HUB_SITE: "Platform.UseSticks.com" })).toBe("platform.usesticks.com");
    expect(hubSite({ STICKS_HUB_URL: "https://platform.usesticks.com/x" })).toBe("platform.usesticks.com");
    expect(hubSite({})).toBeUndefined();
  });

  it("skips the plan check on the hub only", async () => {
    const db = fakeDb({ operator: false, prompt: "" });
    expect(await operatorAllowed(db.query, "platform.usesticks.com", { STICKS_HUB_SITE: "platform.usesticks.com" })).toBe(true);
    expect(await operatorAllowed(db.query, "acme", { STICKS_HUB_SITE: "platform.usesticks.com" })).toBe(false);
  });
});
