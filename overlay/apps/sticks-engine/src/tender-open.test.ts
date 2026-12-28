// The final Submit against the bid's last pack (tender-open.ts).
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { notNamed, staysLocked } from "./tender-open.js";
import { acme, ITEMS, SLUG, world } from "./tender-pack.fixture.js";

const OPEN = ["B-BBEE certificate: missing", "VAT registration number: left open on the forms"];

describe("what a bid still misses stands on the card of its Submit", () => {
  it("stays locked until every open line is named, and says which", () => {
    expect(staysLocked(OPEN, undefined, true)).toContain("B-BBEE certificate: missing; VAT registration number");
    expect(staysLocked(OPEN, ["The B-BBEE certificate is missing"], true)).toMatch(/locked: VAT registration number/);
    expect(staysLocked(OPEN, ["b-bbee certificate", "VAT registration number: left open"], true)).toBeUndefined();
    expect(staysLocked(OPEN, "B-BBEE certificate", true)).toBeDefined(); // no list
    for (const words of [staysLocked(OPEN, [], true)!, staysLocked(OPEN, OPEN, false)!]) expect(words).toContain("Nothing was handed in.");
  });
  it("lets a bid go that has nothing open, or never had a pack", () => {
    expect(staysLocked([], undefined, true)).toBeUndefined();
    expect(staysLocked(null, undefined, false)).toBeUndefined();
    expect(staysLocked([], undefined, false)).toMatch(/Say which bid/);
    expect(notNamed([], ["x"])).toEqual([]);
  });
});

// The pack reads its files with poppler, as in the engine's image; a runner without it leaves this to the build's own tests.
const POPPLER = spawnSync("pdftotext", ["-v"]).status !== null;

describe.skipIf(!POPPLER)("the pack leaves its open lines behind, for its own business only", () => {
  it("keeps what is missing, out of date or open, and forgets it when it is put right", async () => {
    const w = world();
    await w.tools.checklist(acme, { slug: SLUG, items: ITEMS });
    const { body } = await w.tools.pack(acme, { slug: SLUG });
    const open = await w.store.openOf("acme", SLUG);
    expect(open).toEqual(body.still_open);
    expect(open!.length).toBeGreaterThan(0);
    expect(await w.store.openOf("globex", SLUG)).toBeNull();
    expect(await w.store.openOf("acme", "")).toEqual(open);
    expect(staysLocked(open, open, true)).toBeUndefined();
  });
});
