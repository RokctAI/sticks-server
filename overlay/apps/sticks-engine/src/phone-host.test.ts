import { describe, expect, it } from "vitest";
import {
  adoptOurPhoneLines,
  OUR_PHONE_LINE,
  parsePhoneHost,
  phoneLineHost,
  type PhoneHostDeps,
} from "./phone-host.js";
import type { SqlQuery } from "./plugin-draft-store.js";

// Made-up hosts. The hub's one setting is `hub.host`; the saved logins are `rows`.
type Row = { id: string; origin: string; type: string };

function world(rows: Row[], known = ["one.phone.example"]) {
  const hub = { host: "one.phone.example", known, up: true, asked: 0 };
  const query: SqlQuery = async (sql: string, params: unknown[] = []): Promise<unknown[]> => {
    if (sql.includes("JOIN sticks_tenant_pulsar")) return [{ url: "http://hub-app:8001", site: "acme.usesticks.com" }];
    if (sql.includes("SELECT org_id AS org")) return [{ org: "org-acme" }];
    if (sql.startsWith("UPDATE vault_credentials")) {
      const [mark, origins] = params as [string, string[]];
      const hit = rows.filter((r) => r.type === "login" && origins.includes(r.origin));
      for (const r of hit) r.origin = mark;
      return hit.map((r) => ({ id: r.id }));
    }
    return [];
  };
  const deps: PhoneHostDeps = {
    query,
    secret: "s",
    call: async () => {
      hub.asked++;
      if (!hub.up) throw new Error("down");
      return { ok: true, host: hub.host, known: hub.known };
    },
  };
  return { hub, deps };
}

describe("our phone server is one setting on the hub (agent queue item 482)", () => {
  it("a changed setting moves every number of ours at its next call, and no other provider's", async () => {
    const { hub, deps } = world([]);
    const ours = [{ origin: OUR_PHONE_LINE, org: "org-acme" }, { origin: OUR_PHONE_LINE, org: "org-bravo" }];
    const theirs = { origin: "https://sip.provider.example", org: "org-acme" };
    for (const line of ours) expect(await phoneLineHost(deps, line)).toBe("one.phone.example");
    expect(await phoneLineHost(deps, theirs)).toBe("sip.provider.example");
    hub.host = "two.phone.example";
    for (const line of ours) expect(await phoneLineHost(deps, line)).toBe("two.phone.example");
    expect(await phoneLineHost(deps, theirs)).toBe("sip.provider.example");
  });

  it("another provider's line never asks the hub, and ours has no host while the hub is away", async () => {
    const { hub, deps } = world([]);
    hub.up = false;
    expect(await phoneLineHost(deps, { origin: "https://sip.provider.example" })).toBe("sip.provider.example");
    expect(hub.asked).toBe(0);
    expect(await phoneLineHost(deps, { origin: OUR_PHONE_LINE, org: "org-acme" })).toBeUndefined();
  });

  it("saved copies of a host that is or was ours get the mark; everything else stays", async () => {
    const rows: Row[] = [
      { id: "now", origin: "https://one.phone.example", type: "login" },
      { id: "before", origin: "https://old.phone.example", type: "login" },
      { id: "provider", origin: "https://sip.provider.example", type: "login" },
      { id: "lookalike", origin: "https://one.phone.example.evil.example", type: "login" },
      { id: "website", origin: "https://sars.gov.za", type: "login" },
      { id: "key", origin: "https://one.phone.example", type: "bearer" },
    ];
    const { deps } = world(rows, ["one.phone.example", "old.phone.example"]);
    expect(await adoptOurPhoneLines(deps)).toBe(2);
    expect(rows.map((r) => r.origin)).toEqual([
      OUR_PHONE_LINE,
      OUR_PHONE_LINE,
      "https://sip.provider.example",
      "https://one.phone.example.evil.example",
      "https://sars.gov.za",
      "https://one.phone.example",
    ]);
    expect(await adoptOurPhoneLines(deps)).toBe(0);
  });

  it("changes nothing while the hub is away or has no host", async () => {
    const rows: Row[] = [{ id: "now", origin: "https://one.phone.example", type: "login" }];
    const { hub, deps } = world(rows);
    hub.up = false;
    expect(await adoptOurPhoneLines(deps)).toBe(0);
    expect(rows[0]!.origin).toBe("https://one.phone.example");
  });

  it("takes only bare host names from the hub", () => {
    expect(parsePhoneHost({ ok: false, reason: "not_set" })).toBeUndefined();
    for (const bad of ["", "sip:one.example", "one.example:5060", "one.example/x", "One.example", 5, null])
      expect(parsePhoneHost({ ok: true, host: bad })).toBeUndefined();
    expect(parsePhoneHost({ ok: true, host: "one.example", known: ["two.example", "bad host", 7, "one.example"] })).toEqual({
      host: "one.example",
      known: ["one.example", "two.example"],
    });
  });
});
