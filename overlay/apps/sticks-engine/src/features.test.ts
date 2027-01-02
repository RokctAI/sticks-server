import { describe, expect, it } from "vitest";
import { ALL_ON, mergeFeatures, readFeatures, saveFeatures } from "./features.js";

function db() {
  let row: unknown;
  return async (sql: string, p: unknown[] = []): Promise<unknown[]> => {
    if (sql.startsWith("CREATE")) return [];
    if (sql.startsWith("INSERT")) { row = { features: JSON.parse(p[0] as string) }; return []; }
    return row ? [row] : [];
  };
}

describe("hub feature switches", () => {
  it("everything is on until the hub says otherwise", async () => {
    expect(await readFeatures(db())).toEqual(ALL_ON);
  });
  it("plugin building switches start off", async () => {
    const f = await readFeatures(db());
    expect(f.plugin_building).toBe(false);
    expect(f.unsupported_service_plugins).toBe(false);
  });
  it("a missing key keeps its last value; junk is ignored", async () => {
    const q = db();
    await saveFeatures(q, { voice_calls: false });
    const f = await saveFeatures(q, { plugin_building: true, voice_calls: "no", other: true });
    expect(f).toEqual({ ...ALL_ON, voice_calls: false, plugin_building: true });
  });
  it("merge ignores non-objects", () => {
    expect(mergeFeatures(ALL_ON, null)).toEqual(ALL_ON);
  });
});

import { NOT_IN_PLAN, NOT_OPEN, parseAllowedPlugins, planRefusal, pluginAllowed, readSitePlan, saveSitePlan } from "./features.js";

function siteDb() {
  const rows = new Map<string, { features: unknown; allowed_plugins: unknown }>();
  return async (sql: string, p: unknown[] = []): Promise<unknown[]> => {
    if (sql.startsWith("CREATE")) return [];
    if (sql.includes("sticks_site_features") && sql.trimStart().startsWith("INSERT")) {
      rows.set(p[0] as string, { features: JSON.parse(p[1] as string), allowed_plugins: p[2] === null ? null : JSON.parse(p[2] as string) });
      return [];
    }
    if (sql.includes("sticks_site_features")) { const r = rows.get(p[0] as string); return r ? [r] : []; }
    return [];
  };
}

describe("plan gating per site", () => {
  it("no list means every plugin is allowed", async () => {
    const plan = await readSitePlan(siteDb(), "a.example");
    expect(plan.allowedPlugins).toBeNull();
    expect(pluginAllowed(plan, "pulsar-crm")).toBe(true);
  });
  it("each site keeps its own list", async () => {
    const q = siteDb();
    await saveSitePlan(q, "a.example", { allowed_plugins: ["pulsar-projects", "email"] });
    await saveSitePlan(q, "b.example", { allowed_plugins: ["pulsar-crm"] });
    const a = await readSitePlan(q, "a.example");
    expect(pluginAllowed(a, "pulsar-crm")).toBe(false);
    expect(pluginAllowed(a, "email")).toBe(true);
    expect(pluginAllowed(await readSitePlan(q, "b.example"), "pulsar-crm")).toBe(true);
  });
  it("an app that a person connects comes with every plan, whatever the list says", async () => {
    const q = siteDb();
    await saveSitePlan(q, "a.example", { allowed_plugins: ["pulsar-crm"] });
    const plan = await readSitePlan(q, "a.example");
    for (const app of ["gmail", "google_calendar", "google_drive", "github", "linkedin", "m365"]) expect(pluginAllowed(plan, app)).toBe(true);
    for (const sold of ["tenders", "email", "pulsar-projects", "pulsar-documents"]) expect(pluginAllowed(plan, sold)).toBe(false);
  });
  it("only what a higher plan brings is called an upgrade", () => {
    expect(planRefusal("tenders")).toBe(NOT_IN_PLAN);
    for (const part of ["pulsar-projects", "pulsar-hr", "email"]) expect(planRefusal(part)).toBe(NOT_OPEN);
    expect(NOT_OPEN).toContain("never tell the person to upgrade");
  });
  it("a site with no row falls back to the default site", async () => {
    const q = siteDb();
    await saveSitePlan(q, "", { allowed_plugins: ["email"] });
    expect((await readSitePlan(q, "c.example")).allowedPlugins).toEqual(["email"]);
  });
  it("a missing list keeps the last one; null clears it", async () => {
    const q = siteDb();
    await saveSitePlan(q, "a.example", { allowed_plugins: ["email"] });
    expect((await saveSitePlan(q, "a.example", { voice_calls: false })).allowedPlugins).toEqual(["email"]);
    expect((await saveSitePlan(q, "a.example", { allowed_plugins: null })).allowedPlugins).toBeNull();
  });
  it("bad names are dropped", () => {
    expect(parseAllowedPlugins(["email", "bad name", 3, "email"])).toEqual(["email"]);
    expect(parseAllowedPlugins("email")).toBeUndefined();
  });
  it("the hub's own business has what comes with Team and Ultra, and nobody else gets it from that", async () => {
    const was = process.env.STICKS_HUB_SITE;
    process.env.STICKS_HUB_SITE = "sp.example";
    try {
      const q = siteDb();
      await saveSitePlan(q, "SP.example", { voice_calls: false });
      const hub = await readSitePlan(q, "SP.example");
      expect([hub.features.operator, hub.features.assign_people, hub.features.voice_calls]).toEqual([true, true, false]);
      expect((await readSitePlan(q, "sp.example")).features.assign_people).toBe(true);
      for (const site of ["", "acme.example"]) {
        const f = (await readSitePlan(q, site)).features;
        expect([f.operator, f.assign_people]).toEqual([false, false]);
      }
    } finally {
      if (was === undefined) delete process.env.STICKS_HUB_SITE;
      else process.env.STICKS_HUB_SITE = was;
    }
  });
});
